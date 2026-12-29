package expo.modules.ortlite

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.typedarray.TypedArray
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * ONNX 모델을 폰 안에서 돌리는 작은 모듈.
 *  1) open(path)            -> 세션 번호 (백그라운드에서 모델 읽기)
 *  2) setInput(...)         -> 입력을 네이티브 메모리로 복사 (JS 스레드, 빠름)
 *  3) run(id)               -> 계산 (백그라운드), 출력 이름 목록
 *  4) outputDims / outputData -> 결과 꺼내기 (float32는 바이트로, JS에서 Float32Array로 봄)
 */
/**
 * 통화 중에는 계산을 통화 쪽 프로세스(Shizuku)에서 돌리게 하는 연결 고리. call-voice가 채웁니다.
 * 안드로이드는 화면 뒤의 앱에서 빠른 코어 2개를 빼지만(통화 15초쯤부터), 그쪽 프로세스는 앱 관리 대상이 아니라 그대로일 것으로 봄.
 * null을 돌려주면 이 앱 안에서 계산합니다 (준비 중이거나 실패하면).
 */
object RemoteOrt {
  @JvmField @Volatile var runner: java.util.function.Function<android.os.Bundle, android.os.Bundle?>? = null
}

class OrtLiteModule : Module() {
  private val env: OrtEnvironment by lazy { OrtEnvironment.getEnvironment() }
  @Volatile private var lastFast = false
  private val sessions = ConcurrentHashMap<Int, OrtSession>()
  private val inputs = ConcurrentHashMap<Int, MutableMap<String, OnnxTensor>>()
  private val outputs = ConcurrentHashMap<Int, OrtSession.Result>()
  private class Raw(val type: String, val dims: LongArray, val bytes: ByteArray)
  private class Info(val path: String, val threads: Int, val fast: Boolean)
  private val infos = ConcurrentHashMap<Int, Info>()
  private val rawInputs = ConcurrentHashMap<Int, MutableMap<String, Raw>>()
  private val remoteOut = ConcurrentHashMap<Int, Map<String, Raw>>()
  private val nextId = AtomicInteger(1)

  private fun session(id: Int) = sessions[id] ?: throw CodedException("ERR_NO_SESSION", "모델이 열려 있지 않습니다 ($id)", null)

  private fun clearInputs(id: Int) {
    inputs.remove(id)?.values?.forEach { it.close() }
    rawInputs.remove(id)
  }

  private fun clearOutputs(id: Int) {
    outputs.remove(id)?.close()
    remoteOut.remove(id)
  }

  /** 통화 쪽 프로세스에서 계산. 안 되면 null (그때는 여기서 계산) */
  private fun runRemote(id: Int): List<String>? {
    val r = RemoteOrt.runner ?: return null
    val info = infos[id] ?: return null
    val raw = rawInputs[id] ?: return null
    val req = android.os.Bundle().apply {
      putString("path", info.path); putInt("threads", info.threads); putBoolean("fast", info.fast)
      putStringArray("names", raw.keys.toTypedArray())
      for ((n, t) in raw) { putString("t:$n", t.type); putLongArray("d:$n", t.dims); putByteArray("b:$n", t.bytes) }
    }
    val res = runCatching { r.apply(req) }.getOrNull() ?: return null
    val names = res.getStringArray("names") ?: return null
    val out = HashMap<String, Raw>()
    for (n in names) out[n] = Raw(res.getString("t:$n") ?: return null, res.getLongArray("d:$n") ?: return null, res.getByteArray("b:$n") ?: return null)
    remoteOut[id] = out
    return names.toList()
  }

  override fun definition() = ModuleDefinition {
    Name("OrtLite")

    AsyncFunction("open") { path: String, threads: Int, fast: Boolean ->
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
      val s = if (fast) {
        try { env.createSession(file, options(true)).also { lastFast = true } }
        catch (_: Throwable) { lastFast = false; env.createSession(file, options(false)) }
      } else { lastFast = false; env.createSession(file, options(false)) }
      val id = nextId.getAndIncrement()
      sessions[id] = s
      infos[id] = Info(file, if (threads > 0) threads else 4, lastFast)
      id
    }

    Function("lastFast") { lastFast }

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
      // 통화 쪽에서 계산할 때 보낼 원본 바이트
      if (RemoteOrt.runner != null) {
        val bytes = ByteArray(copy.remaining()); copy.duplicate().get(bytes)
        rawInputs.getOrPut(id) { mutableMapOf() }[name] = Raw(type, shape, bytes)
      }
    }

    // 계산은 예전처럼 한 줄로 차례차례 합니다. (동시에 돌리고 CPU 공회전을 끈 버전은
    // 폰에서 오히려 느려져 통화가 밀리고 톤이 나빠졌습니다, 2026-12-24)
    AsyncFunction("run") { id: Int ->
      val s = session(id)
      clearOutputs(id)
      val feeds = inputs[id] ?: throw CodedException("ERR_NO_INPUT", "입력이 없습니다", null)
      if (rawInputs[id]?.size == feeds.size) runRemote(id)?.let { names -> clearInputs(id); return@AsyncFunction names }
      val result = s.run(feeds)
      clearInputs(id)
      outputs[id] = result
      result.map { it.key }
    }

    Function("outputDims") { id: Int, name: String ->
      remoteOut[id]?.get(name)?.let { return@Function it.dims.map { d -> d.toDouble() } }
      val t = outputs[id]?.get(name)?.orElse(null) as? OnnxTensor
        ?: throw CodedException("ERR_NO_OUTPUT", "출력이 없습니다: $name", null)
      t.info.shape.map { it.toDouble() }
    }

    Function("outputData") { id: Int, name: String ->
      remoteOut[id]?.get(name)?.let { return@Function it.bytes }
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
      remoteOut[id]?.get(name)?.let { return@Function it.type }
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

    Function("close") { id: Int ->
      clearInputs(id)
      clearOutputs(id)
      sessions.remove(id)?.close()
      infos.remove(id)
    }
  }
}
