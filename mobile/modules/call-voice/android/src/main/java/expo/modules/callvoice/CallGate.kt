package expo.modules.callvoice

/** 다른 통화나 이전 토글의 지연된 결과를 재사용하지 않는다. */
internal class CallGate {
  var target: String? = null
    private set
  var epoch = 0
    private set
  var converting = false
    private set

  private var sessions: Set<Int> = emptySet()

  fun detect(name: String?, ids: Set<Int> = emptySet()): Boolean {
    val current = if (name == null) emptySet() else ids
    if (name == target && sessions == current) return false
    sessions = current
    target = name
    converting = false
    epoch++
    return true
  }

  fun select(id: Int, enable: Boolean): Boolean {
    if (id != epoch || target == null || enable == converting) return false
    converting = enable
    epoch++
    return true
  }

  fun accepts(id: Int) = id == epoch && converting && target != null
}

internal fun communicationTarget(active: Boolean, selected: Map<Int, String>, inputs: List<Pair<Int, String>>, current: String? = null): String? {
  if (!active) return null
  // 통화 앱 후보만 봅니다. 삼성 '음성 녹음' 같은 녹음 앱이 마이크를 같이 써도 통화를 찾습니다.
  val found = inputs.distinct().filter { (uid, name) -> selected[uid] == name && name !in COMPANIONS }.map { it.second }.distinct()
  // 통화 중에 다른 앱이 마이크를 열어도 처음 잡은 통화 앱을 계속 씁니다.
  if (current != null && current in found) return current
  return found.firstOrNull()
}

/** 자동 인식에서 통화 앱으로 보지 않는 앱 (호출어를 듣느라 마이크를 늘 여는 음성 비서) */
internal val AUTO_SKIP = setOf(
  "com.google.android.googlequicksearchbox", "com.samsung.android.bixby.agent",
  "com.samsung.android.bixby.wakeup", "com.samsung.android.svoiceime", "com.google.android.as",
)

/** 앱 목록을 고르지 않고, 통화 모드에서 마이크를 연 앱을 자동으로 잡습니다 */
internal const val AUTO = "@auto"

/** 통화 중에 같이 마이크를 쓰는 녹음 앱. 통화 앱으로 보지 않고, 변환음을 함께 넣어 녹음에도 변환 목소리가 남게 합니다. */
internal val COMPANIONS = setOf("com.sec.android.app.voicenote")
