package expo.modules.ortlite

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.typedarray.TypedArray
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * ONNX 모델을 폰 안에서 돌리는 작은 모듈.
 *  1) open(path)            -> 세션 번호 (백그라운드에서 모델 읽기)
 *  2) setInput(...)         -> 입력을 네이티브 메모리로 복사 (JS 스레드, 빠름)
 *  3) run(id)               -> 계산 (백그라운드), 출력 이름 목록
 *  4) outputDims / outputData -> 결과 꺼내기 (float32는 바이트로, JS에서 Float32Array로 봄)
 */
class OrtLiteModule : Module() {
  private val env: OrtEnvironment by lazy { OrtEnvironment.getEnvironment() }
  @Volatile private var lastFast = false
  // 정리해 저장한 모델 (SavedModel). 백업에 들어가지 않는 앱 전용 폴더
  private val savedDir by lazy {
    val ctx = appContext.reactContext ?: throw CodedException("ERR_NO_CONTEXT", "앱을 찾지 못했습니다", null)
    java.io.File(ctx.noBackupFilesDir, "models-saved")
  }
  private val saved by lazy {
    SavedModel(savedDir, "${android.os.Build.MODEL} ${android.os.Build.HARDWARE}")
  }
  private val sessions = ConcurrentHashMap<Int, OrtSession>()
  // 무거운 뒷부분만 GPU·NPU에서 계산하는 모델 (PartSession)
  private val parts = ConcurrentHashMap<Int, PartSession>()
  private val npu by lazy { NpuDevice(env, appContext.reactContext ?: throw CodedException("ERR_NO_CONTEXT", "앱을 찾지 못했습니다", null)) }
  private val inputs = ConcurrentHashMap<Int, MutableMap<String, OnnxTensor>>()
  private val outputs = ConcurrentHashMap<Int, OrtSession.Result>()
  private val compared = ConcurrentHashMap<Int, List<ByteArray>>()
  private val nextId = AtomicInteger(1)
  // 동시에 계산하는 줄: 0번은 말 분석과 나머지, 1번은 음높이, 2번은 목소리 만들기, 3번은 GPU가 늦을 때 같은 조각을 NPU로 만드는 줄.
  // Expo의 AsyncFunction은 모두 한 줄에서 차례로 불리므로, 어떤 계산도 그 줄에서 하지 않아야 다음 계산이 바로 시작됩니다.
  // (1.0.26은 말 분석을 그 줄에서 해서, NPU로 말 분석을 하면 음높이가 끝날 때까지 기다렸음)
  private val lanes = List(4) { Executors.newSingleThreadExecutor() }
  private val timer = Executors.newSingleThreadScheduledExecutor()
  // 모델마다 마지막 계산의 [시작, 끝] 시각(ms). 나눈 모델은 앞부분(CPU)이 끝난 시각도. 정말 겹쳐서 돌았는지 앱 기록에 남기는 데 씀
  private val spans = ConcurrentHashMap<Int, List<Double>>()

  private fun session(id: Int) = sessions[id] ?: throw CodedException("ERR_NO_SESSION", "모델이 열려 있지 않습니다 ($id)", null)

  private fun part(id: Int) = parts[id] ?: throw CodedException("ERR_NO_SESSION", "모델이 열려 있지 않습니다 ($id)", null)

  private fun clearInputs(id: Int) {
    inputs.remove(id)?.values?.forEach { it.close() }
  }

  private fun clearOutputs(id: Int) {
    outputs.remove(id)?.close()
  }

  private fun TypedArray.direct() = toDirectBuffer().order(ByteOrder.nativeOrder())
  private fun floats(a: TypedArray) = FloatArray(a.length).also { a.direct().asFloatBuffer().get(it) }

  // shrink: 긴 소리(글 읽기·녹음 등록)를 계산한 뒤 쓰고 남은 메모리를 바로 폰에 돌려줌 (ONNX Runtime 기능, 결과 값은 같음)
  private fun compute(id: Int, shrink: Boolean): List<String> {
    val p = parts[id]
    val s = if (p == null) session(id) else null
    PerfHint.running()
    clearOutputs(id)
    val feeds = inputs[id] ?: throw CodedException("ERR_NO_INPUT", "입력이 없습니다", null)
    val from = System.nanoTime()
    val result = if (s == null) p!!.run(feeds) else if (!shrink) s.run(feeds) else try {
      OrtSession.RunOptions().use { o ->
        o.addRunConfigEntry("memory.enable_memory_arena_shrinkage", "cpu:0")
        s.run(feeds, o)
      }
    } catch (_: ai.onnxruntime.OrtException) { s.run(feeds) } // 이 기능이 안 되는 기기면 예전처럼 계산
    spans[id] = listOf(from / 1e6, System.nanoTime() / 1e6) + listOfNotNull(p?.let { it.headDone / 1e6 })
    clearInputs(id)
    outputs[id] = result
    return result.map { it.key }
  }

  override fun definition() = ModuleDefinition {
    Name("OrtLite")

    AsyncFunction("open") { path: String, threads: Int, fast: Boolean, keep: Boolean ->
      val file = path.removePrefix("file://")
      fun options(xnn: Boolean): OrtSession.SessionOptions {
        val opts = OrtSession.SessionOptions()
        opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
        if (xnn) {
          // XNNPACK: ARM에 맞춘 빠른 계산. 스레드는 XNNPACK 쪽이 맡고 기본 쪽은 1개로 둡니다 (ONNX Runtime 권장).
          opts.addXnnpack(mapOf("intra_op_num_threads" to (if (threads > 0) threads else 4).toString()))
          opts.setIntraOpNumThreads(1)
        } else if (threads > 0) opts.setIntraOpNumThreads(threads)
        return opts
      }
      // 빠른 계산이 안 되는 기기·모델이면 조용히 기본 계산으로 엽니다
      val (s, tids) = PerfHint.opening { if (keep && !fast) {
        lastFast = false
        saved.open(env, file) { OrtSession.SessionOptions().apply { if (threads > 0) setIntraOpNumThreads(threads) } }
      } else if (fast) {
        try { env.createSession(file, options(true)).also { lastFast = true } }
        catch (_: Throwable) { lastFast = false; env.createSession(file, options(false)) }
      } else { lastFast = false; env.createSession(file, options(false)) } }
      val id = nextId.getAndIncrement()
      sessions[id] = s
      PerfHint.add(id, tids)
      id
    }

    // 모델을 나눠 무거운 뒷부분을 device("gpu"·"npu")에서 계산하게 엶. 안 되면 CPU로 몰래 바꾸지 않고 오류를 냄
    AsyncFunction("openPart") { path: String, threads: Int, stage: String, device: String ->
      val ctx = appContext.reactContext ?: throw CodedException("ERR_NO_CONTEXT", "앱을 찾지 못했습니다", null)
      val id = nextId.getAndIncrement()
      val file = java.io.File(path.removePrefix("file://"))
      // 앱을 업데이트하거나 폰 시스템이 바뀌면 다시 준비함
      val cache = if (device != "npu") null else runCatching {
        val app = ctx.packageManager.getPackageInfo(ctx.packageName, 0).lastUpdateTime
        val files = SavedModel.files(file)
        NpuCache(java.io.File(savedDir, "${file.nameWithoutExtension}.npu"),
          (listOf(file.path) + files.map { "${it.name} ${it.length()} ${it.lastModified()}" } + env.version + "$app" + android.os.Build.FINGERPRINT).joinToString("\n"),
          files.sumOf { it.length() } * 2 + 500_000_000L)
      }.getOrNull()
      parts[id] = PartSession(env, file.path, stage, device, threads, ctx.cacheDir, cache) { o ->
        if (device == "npu") npu.addTo(o) else o.addWebGPU(emptyMap())
      }
      id
    }

    // 실제로 [GPU·NPU, CPU]에서 한 계산 수. 부른 뒤에는 세지 않음
    AsyncFunction("partPlacement") { id: Int -> part(id).placement() }

    // setInput으로 넣은 입력을 고른 곳과 CPU에서 함께 계산 (음질 확인용, PartSession.compare). 결과는 partOutput으로 꺼냄 (0=고른 곳, 1=CPU)
    AsyncFunction("partCompare") { id: Int, lane: Int, promise: Promise ->
      lanes[lane].execute {
        try { compared[id] = part(id).compare(inputs[id] ?: emptyMap()); promise.resolve(null) }
        catch (e: Throwable) { promise.reject("ERR_COMPARE", e.message ?: e.javaClass.simpleName, e) }
        finally { clearInputs(id) }
      }
    }
    Function("partOutput") { id: Int, which: Int ->
      val out = compared[id]?.get(which) ?: throw CodedException("ERR_NO_OUTPUT", "비교한 결과가 없습니다", null)
      if (which == 1) compared.remove(id)
      out
    }

    // NPU 모델에서 index번째 길이만 열어 둠 (PartSession.keepOnly). 계산과 같은 줄에서 해서 다른 일을 막지 않음
    AsyncFunction("partKeepOnly") { id: Int, index: Int, lane: Int, promise: Promise ->
      lanes[lane].execute {
        try { part(id).keepOnly(index); promise.resolve(null) }
        catch (e: Throwable) { promise.reject("ERR_KEEP", e.message ?: e.javaClass.simpleName, e) }
      }
    }

    Function("lastFast") { lastFast }

    // 마지막 모델을 저장본으로 열었는지 (앱 기록용), 원본이 지워진 저장본 치우기
    Function("lastSaved") { saved.last }
    AsyncFunction("cleanSaved") { saved.clean() }

    // 파일 복사 (content:// 또는 file://). 끝까지 다 쓴 뒤에 바이트 수를 돌려줍니다.
    AsyncFunction("copyFile") { from: String, to: String ->
      val ctx = appContext.reactContext ?: throw CodedException("ERR_NO_CONTEXT", "앱을 찾지 못했습니다", null)
      val dest = java.io.File(to.removePrefix("file://"))
      dest.parentFile?.mkdirs()
      val tmp = java.io.File(dest.path + ".part")
      val input = if (from.startsWith("content://")) {
        ctx.contentResolver.openInputStream(android.net.Uri.parse(from))
      } else {
        java.io.FileInputStream(android.net.Uri.decode(from.removePrefix("file://")))
      } ?: throw CodedException("ERR_OPEN", "파일을 열지 못했습니다: $from", null)
      var n = 0L
      input.use { inp -> java.io.FileOutputStream(tmp).use { out -> n = inp.copyTo(out, 1 shl 20); out.fd.sync() } }
      if (dest.exists()) dest.delete()
      if (!tmp.renameTo(dest)) throw CodedException("ERR_RENAME", "파일을 저장하지 못했습니다", null)
      n.toDouble()
    }

    Function("fileSize") { path: String -> java.io.File(path.removePrefix("file://")).length().toDouble() }

    Function("inputNames") { id: Int -> session(id).inputNames.toList() }

    Function("setInput") { id: Int, name: String, type: String, dims: List<Long>, data: TypedArray ->
      val shape = dims.toLongArray()
      val src = data.toDirectBuffer().order(ByteOrder.nativeOrder())
      val copy = ByteBuffer.allocateDirect(src.remaining()).order(ByteOrder.nativeOrder())
      copy.put(src.duplicate()); copy.rewind()
      val tensor = when (type) {
        "float32" -> OnnxTensor.createTensor(env, copy.asFloatBuffer(), shape)
        "int64" -> OnnxTensor.createTensor(env, copy.asLongBuffer(), shape)
        else -> throw CodedException("ERR_TYPE", "지원하지 않는 입력 형식: $type", null)
      }
      val map = inputs.getOrPut(id) { mutableMapOf() }
      map.remove(name)?.close()
      map[name] = tensor
    }

    // lane(0=말 분석과 나머지, 1=음높이, 2=목소리 만들기, 3=이어받는 NPU)이 다르면 동시에 계산함.
    // 2026-12-24에 전부 동시에 돌리고 CPU 공회전까지 껐을 때는 CPU 모델끼리 코어를 다퉈 느려졌습니다. 그래서 공회전은 그대로 두고,
    // 음높이는 남는 코어 2개만 쓰고, CPU에서 만드는 목소리는 다른 계산과 겹치지 않게 부르는 쪽(engine.ts)이 정합니다.
    AsyncFunction("run") { id: Int, shrink: Boolean, lane: Int, promise: Promise ->
      lanes[lane].execute {
        try { promise.resolve(compute(id, shrink)) }
        catch (e: CodedException) { promise.reject(e) }
        catch (e: Throwable) { promise.reject("ERR_RUN", e.message ?: e.javaClass.simpleName, e) }
      }
    }

    Function("lastRun") { id: Int -> spans[id] ?: emptyList<Double>() }

    // ms 뒤에 끝남. JS 타이머는 앱이 뒤에 있으면 멈추므로 통화 중에도 시간을 잴 수 있게 여기서 잼
    AsyncFunction("after") { ms: Long, promise: Promise ->
      timer.schedule({ promise.resolve(null) }, ms, TimeUnit.MILLISECONDS)
      Unit
    }

    OnDestroy { lanes.forEach { it.shutdown() }; timer.shutdownNow() }

    Function("outputDims") { id: Int, name: String ->
      val t = outputs[id]?.get(name)?.orElse(null) as? OnnxTensor
        ?: throw CodedException("ERR_NO_OUTPUT", "출력이 없습니다: $name", null)
      t.info.shape.map { it.toDouble() }
    }

    Function("outputData") { id: Int, name: String ->
      val t = outputs[id]?.get(name)?.orElse(null) as? OnnxTensor
        ?: throw CodedException("ERR_NO_OUTPUT", "출력이 없습니다: $name", null)
      // 네이티브 메모리를 바이트로 그대로 복사합니다 (안드로이드는 리틀 엔디언). 자료형은 outputType으로 따로 알려 줍니다.
      val src = t.byteBuffer ?: throw CodedException("ERR_OUTPUT", "출력을 읽지 못했습니다: $name", null)
      val out = ByteArray(src.remaining())
      src.get(out)
      out
    }

    // 출력 자료형: SWIFT의 pitch는 float64라서 float32로 읽으면 엉뚱한 값이 됩니다
    Function("outputType") { id: Int, name: String ->
      val t = outputs[id]?.get(name)?.orElse(null) as? OnnxTensor
        ?: throw CodedException("ERR_NO_OUTPUT", "출력이 없습니다: $name", null)
      when (t.info.type) {
        ai.onnxruntime.OnnxJavaType.FLOAT -> "float32"
        ai.onnxruntime.OnnxJavaType.DOUBLE -> "float64"
        ai.onnxruntime.OnnxJavaType.INT64 -> "int64"
        ai.onnxruntime.OnnxJavaType.INT32 -> "int32"
        else -> t.info.type.toString()
      }
    }

    // 음색 맞추기 계산 (VoiceEq). 결과는 JS가 넘긴 배열(bands, output)에 바로 씁니다
    Function("eqBands") { x: TypedArray, sr: Int, nfft: Int, edges: TypedArray, bands: TypedArray ->
      val out = DoubleArray(bands.length)
      val n = VoiceEq.bands(floats(x), sr, nfft, DoubleArray(edges.length).also { edges.direct().asDoubleBuffer().get(it) }, out)
      bands.direct().asDoubleBuffer().put(out)
      n
    }

    Function("eqFilter") { taps: TypedArray, input: TypedArray, output: TypedArray ->
      output.direct().asFloatBuffer().put(VoiceEq.filter(floats(taps), floats(input)))
      Unit
    }

    // 조각 길이와 걸린 시간을 폰에 알림 (PerfHint). 돌려주는 상태는 앱 기록에 남김
    Function("perfHint") { blockMs: Int, actualMs: Int -> PerfHint.report(appContext.reactContext, blockMs, actualMs) }

    Function("close") { id: Int ->
      PerfHint.remove(id)
      clearInputs(id)
      clearOutputs(id)
      spans.remove(id)
      compared.remove(id)
      sessions.remove(id)?.close()
      parts.remove(id)?.close()
    }
  }
}
