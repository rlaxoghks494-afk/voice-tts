package expo.modules.ortlite

import ai.onnxruntime.OrtSession
import java.io.File

/**
 * NPU용으로 준비한 모델을 저장해 두고 그 파일로 엽니다 (ONNX Runtime QNN의 context cache).
 * 매번 새로 준비하면 준비에 쓴 메모리를 앱이 계속 쥐고 있어서 (PC에서 말 분석 한 길이에 약 650MB, 저장본으로 열면 약 200MB) 뒤에 있을 때 메모리 부족으로 꺼졌습니다 (12-31 하린님).
 * NPU에서 도는 내용은 같은 것이라 결과가 같고, 여는 시간도 짧아집니다. 저장할 곳이 모자라거나 실패하면 예전처럼 바로 엽니다.
 *
 * dir: 모델 하나의 저장 폴더, stamp: 원본 모델·앱·폰이 그대로인지 (첫 줄은 원본 경로, SavedModel.clean이 봄)
 */
internal class NpuCache(private val dir: File, private val stamp: String, private val need: Long) {
  private val opening = File(dir, "opening")

  init {
    val s = File(dir, "stamp")
    // opening이 남아 있으면 저장본을 만들거나 쓰는 도중 앱이 통째로 꺼진 것이라 저장본을 믿지 않음
    if (opening.exists() || !s.exists() || s.readText() != stamp) {
      dir.deleteRecursively()
      if (dir.mkdirs()) s.writeText(stamp)
    }
  }

  /** 실제로 계산까지 됐음: 저장본을 다음에도 믿음 */
  fun worked() { unproven?.let { proven += it; unproven = null; opening.delete() } }
  private var unproven: String? = null
  private val proven = HashSet<String>()

  /** 앱을 켠 뒤 저장본으로 열어 실제로 계산까지 해 본 길이인지: 닫았다가 저장본으로 빨리 다시 열 수 있음 */
  fun has(name: String) = name in proven && File(dir, "$name.ok").exists()
  /** has인 것을 다시 엶. 이미 돼 본 것이라 opening을 남기지 않음 (쉬는 동안 앱이 꺼져도 저장본을 버리지 않게) */
  fun again(name: String, load: (File) -> OrtSession): OrtSession = load(File(dir, "$name.onnx"))

  /** name: 길이마다 다른 이름, make: 저장하면서 여는 함수(null이면 저장하지 않음), load: 저장본을 여는 함수 */
  fun open(name: String, make: (File?) -> OrtSession, load: (File) -> OrtSession): OrtSession {
    val model = File(dir, "$name.onnx")
    val done = File(dir, "$name.ok")
    try {
      if (!done.exists()) {
        check(dir.usableSpace > need) { "저장할 곳이 모자라요" }
        opening.writeText(name)
        make(model).close() // 준비에 쓴 메모리는 여기서 돌려줌
        done.writeText("")
      }
      opening.writeText(name)
      unproven = name
      return load(model)
    } catch (_: Throwable) {
      done.delete()
      dir.listFiles().orEmpty().filter { it.name.startsWith(name) }.forEach { it.delete() }
      opening.delete(); unproven = null
      return make(null)
    }
  }
}
