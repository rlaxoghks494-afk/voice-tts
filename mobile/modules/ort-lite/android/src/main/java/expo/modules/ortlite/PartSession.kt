package expo.modules.ortlite

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OnnxTensorLike
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import java.io.File
import kotlin.math.sqrt

/**
 * 모델의 무거운 뒷부분을 GPU나 NPU에서 계산하는 세션 (계산 방식 시험용, 기본은 쓰지 않음).
 * 앞부분은 CPU 32비트로 계산해 뒷부분에 넘깁니다. GPU·NPU로 열리지 않으면 CPU로 몰래 바꾸지 않고 오류를 냅니다.
 */
internal class PartSession(
  private val env: OrtEnvironment, path: String, stage: String, private val device: String, private val threads: Int,
  private val profileDir: File, private val addDevice: (OrtSession.SessionOptions) -> Unit,
) : AutoCloseable {
  private val parts = SplitModel.split(File(path), stage)
  private val head: OrtSession
  /** 크기별 뒷부분. GPU는 크기가 바뀌어도 하나로 됨 */
  private val tails = HashMap<String, OrtSession>()
  private var profiling = true

  init {
    head = try { options().use { env.createSession(parts.head.path, it) } } catch (e: Throwable) { deleteFiles(); throw e }
  }

  private fun options() = OrtSession.SessionOptions().apply {
    setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
    if (threads > 0) setIntraOpNumThreads(threads)
  }

  private fun cutsOf(r: OrtSession.Result): Map<String, OnnxTensor> = parts.cuts.associateWith { r.get(it).get() as OnnxTensor }

  private fun tail(cuts: Map<String, OnnxTensor>): OrtSession {
    val fixed = device == "npu"
    val key = if (fixed) cuts.values.joinToString { it.info.shape.joinToString("x") } else ""
    return tails.getOrPut(key) {
      options().use { o ->
        addDevice(o)
        if (fixed) {
          parts.cuts.forEachIndexed { i, c -> cuts.getValue(c).info.shape.forEachIndexed { a, n -> o.setSymbolicDimensionValue(SplitModel.dim(i, a), n) } }
          // 하나라도 NPU에서 안 되면 CPU로 넘기지 말고 오류를 내게 함
          o.addConfigEntry("session.disable_cpu_ep_fallback", "1")
        }
        if (profiling) o.enableProfiling(File(profileDir, "part-$device").path)
        env.createSession(parts.tail.path, o)
      }
    }
  }

  @Synchronized fun run(feeds: Map<String, OnnxTensorLike>): OrtSession.Result =
    head.run(feeds).use { h -> cutsOf(h).let { tail(it).run(it) } }

  /** 같은 입력을 뒷부분만 CPU로도 계산해 얼마나 같은지 (1이면 똑같음). 목소리 모델의 무작위 소리는 앞부분에 있어 비교에 섞이지 않음 */
  @Synchronized fun match(feeds: Map<String, OnnxTensorLike>): Double = head.run(feeds).use { h ->
    val cuts = cutsOf(h)
    val a = tail(cuts).run(cuts).use { (it.get(0) as OnnxTensor).floatBuffer }
    val b = options().use { env.createSession(parts.tail.path, it) }.use { cpu -> cpu.run(cuts).use { (it.get(0) as OnnxTensor).floatBuffer } }
    var ab = 0.0; var aa = 0.0; var bb = 0.0
    if (a.remaining() != b.remaining()) return 0.0
    while (a.hasRemaining()) { val x = a.get().toDouble(); val y = b.get().toDouble(); ab += x * y; aa += x * x; bb += y * y }
    (ab / sqrt(aa * bb + 1e-30)).takeIf { it.isFinite() } ?: 0.0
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

  private fun deleteFiles() { parts.head.delete(); parts.tail.delete() }

  @Synchronized override fun close() {
    runCatching { placement() }
    tails.values.forEach { it.close() }
    tails.clear()
    head.close()
    deleteFiles()
  }
}
