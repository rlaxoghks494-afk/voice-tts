package expo.modules.ortlite

import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import java.io.File

/**
 * 모델을 이 폰에 맞게 한 번 정리해 저장해 두고, 다음부터는 그 파일로 엽니다 (ONNX Runtime의 offline 최적화).
 * 숫자(가중치)를 메모리에 새로 만들지 않고 저장한 파일을 그대로 보게 되어, 앱이 쥐고 있는 메모리와 여는 시간이 줄어듭니다.
 * 계산은 원래 모델을 그냥 열었을 때와 같습니다 (같은 단계로 정리하고, 다시 열 때는 더 정리하지 않음).
 * 저장 공간이 모자라거나 무엇이든 실패하면 원래 모델을 예전처럼 엽니다.
 */
internal class SavedModel(private val root: File, private val device: String) {
  /** 마지막으로 연 방법 (앱 기록용): saved=저장해 둔 것, new=이번에 만듦, 그 밖은 예전처럼 연 이유 */
  @Volatile var last = "off"
    private set

  /** options: 스레드 수만 정한 새 설정을 만들어 주는 함수 */
  @Synchronized fun open(env: OrtEnvironment, path: String, options: () -> OrtSession.SessionOptions): OrtSession {
    val saved = runCatching { openSaved(env, File(path), options) }.getOrElse { last = "err:${it.javaClass.simpleName}"; null }
    return saved ?: options().use { o ->
      o.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
      env.createSession(path, o)
    }
  }

  private fun openSaved(env: OrtEnvironment, src: File, options: () -> OrtSession.SessionOptions): OrtSession? {
    val name = src.nameWithoutExtension
    val dir = File(root, name)
    val stamp = stamp(env, src)
    // 실패하거나 여는 도중 앱이 통째로 꺼지면 이 파일이 남습니다. 같은 모델로 두 번 그러면 더는 시도하지 않음
    val tries = File(root, "$name.try")
    val before = tries.takeIf { it.exists() }?.readText()?.split('\n', limit = 2)
    val count = if (before?.getOrNull(1) == stamp) before[0].toIntOrNull() ?: 0 else 0
    if (count >= 2) { dir.deleteRecursively(); last = "stopped"; return null }

    val model = File(dir, MODEL)
    val stampFile = File(dir, "stamp")
    var ready = model.exists() && stampFile.exists() && stampFile.readText() == stamp
    if (!ready) {
      dir.deleteRecursively()
      // 저장본은 원본의 1.5배쯤이라, 원본의 2배와 여유 500MB가 있을 때만
      if (root.apply { mkdirs() }.usableSpace < files(src).sumOf { it.length() } * 2 + 500_000_000L) { last = "nospace"; return null }
    }
    tries.writeText("${count + 1}\n$stamp")
    try {
      val made = !ready
      if (made) {
        check(dir.mkdirs())
        options().use { o ->
          o.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
          o.setOptimizedModelFilePath(model.path)
          o.addConfigEntry("session.optimized_model_external_initializers_file_name", "model.bin")
          o.addConfigEntry("session.optimized_model_external_initializers_min_size_in_bytes", "1024")
          env.createSession(src.path, o).close()
        }
        stampFile.writeText(stamp) // 끝까지 저장한 뒤에만 표시
        ready = true
      }
      val s = options().use { o ->
        o.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.NO_OPT)
        env.createSession(model.path, o)
      }
      tries.delete()
      last = if (made) "new" else "saved"
      return s
    } catch (e: Throwable) {
      dir.deleteRecursively() // 시도 횟수는 남겨서, 두 번 실패하면 열 때마다 다시 만들지 않음
      throw e
    }
  }

  /** 원래 모델이 지워졌으면 저장본도 지움 (모델을 지운 뒤 목소리가 폰에 남지 않게) */
  @Synchronized fun clean() {
    root.listFiles().orEmpty().filter { it.isDirectory }.forEach { dir ->
      val src = runCatching { File(dir, "stamp").readLines().first() }.getOrNull()
      if (src == null || !File(src).exists()) dir.deleteRecursively()
    }
  }

  /** 원본·계산 라이브러리·폰이 그대로인지. 하나라도 바뀌면 다시 만듦 */
  private fun stamp(env: OrtEnvironment, src: File) =
    (listOf(src.path) + files(src).map { "${it.name} ${it.length()} ${it.lastModified()}" } + env.version + device).joinToString("\n")

  companion object {
    private const val MODEL = "model.onnx"
    /** 모델 파일과, 숫자를 따로 둔 파일(voice.weights) */
    fun files(src: File) = listOf(src, File(src.parentFile, "${src.nameWithoutExtension}.weights")).filter { it.exists() }
  }
}
