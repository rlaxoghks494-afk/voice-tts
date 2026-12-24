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

internal fun communicationTarget(active: Boolean, selected: Map<Int, String>, inputs: List<Pair<Int, String>>): String? {
  if (!active) return null
  // 선택한 통화 앱만 봅니다. 삼성 '음성 녹음' 같은 다른 앱이 마이크를 같이 써도 통화를 찾습니다.
  // 선택한 앱 둘이 동시에 마이크를 쓰면 어느 쪽인지 모르므로 찾지 않습니다.
  val (_, pkg) = inputs.distinct().filter { (uid, name) -> selected[uid] == name && name !in COMPANIONS }.singleOrNull() ?: return null
  return pkg
}

/** 통화 중에 같이 마이크를 쓰는 녹음 앱. 통화 앱으로 보지 않고, 변환음을 함께 넣어 녹음에도 변환 목소리가 남게 합니다. */
internal val COMPANIONS = setOf("com.sec.android.app.voicenote")
