package expo.modules.callvoice

/** 다른 통화나 이전 토글의 지연된 결과를 재사용하지 않는다. */
internal class CallGate {
  var target: String? = null
    private set
  var epoch = 0
    private set
  var converting = false
    private set

  fun detect(name: String?): Boolean {
    if (name == target) return false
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
  val (uid, pkg) = inputs.distinct().singleOrNull() ?: return null
  return selected[uid]?.takeIf { it == pkg }
}
