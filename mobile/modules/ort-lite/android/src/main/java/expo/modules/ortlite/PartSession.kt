package expo.modules.ortlite

import ai.onnxruntime.OnnxJavaType
import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OnnxTensorLike
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * 모델의 무거운 뒷부분을 GPU나 NPU에서 계산하는 세션 (src/voice/device.ts).
 * 앞부분은 CPU 32비트로 계산해 뒷부분에 넘깁니다. GPU·NPU로 열리지 않으면 CPU로 몰래 바꾸지 않고 오류를 냅니다.
 */
internal class PartSession(
  private val env: OrtEnvironment, path: String, stage: String, private val device: String, private val threads: Int,
  private val profileDir: File, private val cache: NpuCache?, private val addDevice: (OrtSession.SessionOptions) -> Unit,
) : AutoCloseable {
  private val parts = SplitModel.split(File(path), stage, device)
  private val head: OrtSession
  /** 크기별 뒷부분. GPU는 크기가 바뀌어도 하나로 됨 */
  private val tails = HashMap<String, OrtSession>()
  private var profiling = true
  private var written = false
  /** NPU에서 계산해 본 길이들 (처음 쓴 순서): 저장본 이름 */
  private val names = LinkedHashSet<String>()
  /** 한 길이만 열어 두는 중 */
  private var single = false
  private var closed = false

  init {
    head = try { options().use { env.createSession(parts.head.path, it) } } catch (e: Throwable) { deleteFiles(); throw e }
  }

  private fun options() = OrtSession.SessionOptions().apply {
    setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
    if (threads > 0) setIntraOpNumThreads(threads)
  }

  private fun cutsOf(r: OrtSession.Result): Map<String, OnnxTensor> = parts.cuts.associateWith { r.get(it).get() as OnnxTensor }

  private fun tail(cuts: Map<String, OnnxTensor>): OrtSession {
    // 처음 한 번: 앞부분이 실제로 내놓은 값에서 자료형과 축의 개수를 읽어 뒷부분을 만듦
    if (!written) { parts.writeTail(parts.cuts.map { c -> cuts.getValue(c).info.let { SplitModel.Cut(onnxNumber(it.type), it.shape.size) } }); written = true }
    val fixed = device == "npu"
    val key = if (fixed) cuts.values.joinToString("_") { it.info.shape.joinToString("x") } else ""
    tails[key]?.let { return it }
    if (single && key in names && show(key)) return tails.getValue(key)
    /** 새로 준비해서 엶. save: 준비한 것을 저장할 파일 */
    fun open(save: File? = null) = options().use { o ->
      if (save != null) {
        o.addConfigEntry("ep.context_enable", "1")
        o.addConfigEntry("ep.context_file_path", save.path)
        o.addConfigEntry("ep.context_embed_mode", "0")
      }
      addDevice(o)
      if (fixed) {
        parts.cuts.forEachIndexed { i, c -> cuts.getValue(c).info.shape.forEachIndexed { a, n -> o.setSymbolicDimensionValue(SplitModel.dim(i, a), n) } }
      }
      // 하나라도 NPU에서 안 되면 CPU로 넘기지 말고 오류를 내게 함
      if (fixed) o.addConfigEntry("session.disable_cpu_ep_fallback", "1")
      if (profiling && save == null) o.enableProfiling(File(profileDir, "part-$device").path)
      env.createSession(parts.tail.path, o)
    }
    return (cache?.open(key, { open(save = it) }, ::load) ?: open()).also { tails[key] = it; names += key }
  }

  /** NPU용으로 저장해 둔 것을 엶 */
  private fun load(saved: File) = options().use { o ->
    addDevice(o)
    o.addConfigEntry("session.disable_cpu_ep_fallback", "1")
    if (profiling) o.enableProfiling(File(profileDir, "part-$device").path)
    env.createSession(saved.path, o)
  }

  /**
   * 처음 쓴 순서로 index번째 길이만 열어 둠: 통화와 실시간은 함께 쓰지 않는데 둘 다 열어 두면 메모리를 두 배로 씀 (12-31 유인나님).
   * 저장본이 없으면 다시 여는 데 몇 초가 걸리므로 예전처럼 둘 다 둠
   */
  @Synchronized fun keepOnly(index: Int) {
    if (closed || device != "npu" || profiling || !names.all { cache?.has(it) == true }) return
    show(names.elementAtOrNull(index) ?: return)
  }

  /** 다른 길이를 먼저 닫고 name을 저장본으로 엶. 못 열면 false (그때 예전처럼 새로 준비함) */
  private fun show(name: String): Boolean {
    single = true
    tails.keys.filter { it != name }.forEach { tails.remove(it)?.close() }
    if (name in tails) return true
    return runCatching { tails[name] = cache!!.again(name, ::load) }.isSuccess
  }

  /** 마지막 계산에서 앞부분(CPU)이 끝난 때 (System.nanoTime, 앱 기록용) */
  @Volatile var headDone = 0L
    private set

  @Synchronized fun run(feeds: Map<String, OnnxTensorLike>): OrtSession.Result =
    head.run(feeds).use { h -> headDone = System.nanoTime(); cutsOf(h).let { tail(it).run(it) } }.also { cache?.worked() }

  /**
   * 음질 확인용 (src/voice/quality.ts): 앞부분은 한 번만 계산하고, 뒷부분만 [고른 곳, CPU]에서 각각 계산해 두 소리를 돌려줌.
   * 목소리 모델이 넣는 무작위 잡음은 앞부분에 있어, 멀쩡하면 두 소리가 거의 똑같음
   */
  @Synchronized fun compare(feeds: Map<String, OnnxTensorLike>): List<ByteArray> = head.run(feeds).use { h ->
    val cuts = cutsOf(h)
    val there = tail(cuts).run(cuts).use(::floats)
    cache?.worked()
    listOf(there, options().use { env.createSession(parts.tail.path, it) }.use { cpu -> cpu.run(cuts).use(::floats) })
  }

  private fun floats(r: OrtSession.Result): ByteArray {
    val f = (r.get(0) as OnnxTensor).floatBuffer
    return ByteBuffer.allocate(f.remaining() * 4).order(ByteOrder.LITTLE_ENDIAN).also { it.asFloatBuffer().put(f) }.array()
  }

  /** 뒷부분을 실제로 어디서 계산했는지 센 뒤 재기를 끝냅니다: [GPU·NPU에서 한 계산 묶음, CPU로 넘어간 계산] */
  @Synchronized fun placement(): List<Int> {
    if (!profiling) return emptyList()
    profiling = false
    var there = 0; var cpu = 0
    tails.values.forEach { s ->
      val f = File(s.endProfiling())
      f.forEachLine { l -> if ("_kernel_time" in l) { if ("\"CPUExecutionProvider\"" in l) cpu++ else if ("ExecutionProvider\"" in l) there++ } }
      f.delete()
    }
    return listOf(there, cpu)
  }

  /** ONNX 파일에 적는 자료형 번호 (onnx.proto TensorProto.DataType). 자바 API의 번호와는 다름 */
  private fun onnxNumber(t: OnnxJavaType) = when (t) {
    OnnxJavaType.FLOAT -> 1; OnnxJavaType.UINT8 -> 2; OnnxJavaType.INT8 -> 3; OnnxJavaType.INT16 -> 5; OnnxJavaType.INT32 -> 6
    OnnxJavaType.INT64 -> 7; OnnxJavaType.BOOL -> 9; OnnxJavaType.FLOAT16 -> 10; OnnxJavaType.DOUBLE -> 11; OnnxJavaType.BFLOAT16 -> 16
    else -> error("나눈 자리의 자료형을 쓸 수 없어요: $t")
  }

  private fun deleteFiles() { parts.head.delete(); parts.tail.delete() }

  @Synchronized override fun close() {
    closed = true
    runCatching { placement() }
    tails.values.forEach { it.close() }
    tails.clear()
    head.close()
    deleteFiles()
  }
}
