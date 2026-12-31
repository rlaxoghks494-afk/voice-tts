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
  private val profileDir: File, private val addDevice: (OrtSession.SessionOptions) -> Unit,
) : AutoCloseable {
  private val parts = SplitModel.split(File(path), stage, device)
  private val head: OrtSession
  /** 크기별 뒷부분. GPU는 크기가 바뀌어도 하나로 됨 */
  private val tails = HashMap<String, OrtSession>()
  private var profiling = true
  private var written = false
  /** 비교할 때만 여는, 같은 뒷부분의 CPU 계산 */
  private var cpuTail: OrtSession? = null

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

  /** 같은 입력을 뒷부분만 CPU로도 계산해 [고른 곳, CPU]의 결과를 함께 돌려줍니다 (비교용).
   *  목소리 모델의 무작위 소리는 앞부분에 있어 비교에 섞이지 않음 */
  @Synchronized fun compare(feeds: Map<String, OnnxTensorLike>): List<ByteBuffer> = head.run(feeds).use { h ->
    val cuts = cutsOf(h)
    val there = tail(cuts).run(cuts).use { floats(it) }
    val cpu = cpuTail ?: options().use { env.createSession(parts.tail.path, it) }.also { cpuTail = it }
    listOf(there, cpu.run(cuts).use { floats(it) })
  }

  private fun floats(r: OrtSession.Result): ByteBuffer {
    val f = (r.get(0) as OnnxTensor).floatBuffer
    return ByteBuffer.allocate(f.remaining() * 4).order(ByteOrder.LITTLE_ENDIAN).also { it.asFloatBuffer().put(f) }
  }

  /** 뒷부분을 실제로 어디서 계산했는지 센 뒤 재기를 끝냅니다: [GPU·NPU에서 한 계산 묶음, CPU로 넘어간 계산] */
  @Synchronized fun placement(): List<Int> {
    cpuTail?.close(); cpuTail = null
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
    runCatching { placement() }
    tails.values.forEach { it.close() }
    tails.clear()
    head.close()
    deleteFiles()
  }
}
