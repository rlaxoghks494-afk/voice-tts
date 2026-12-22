package expo.modules.callvoice

internal const val PHONE = "@phone"

// 통신사 통화는 전화 앱의 마이크 UID에 속하지 않는다.
internal fun phoneChoices(dialerLabel: String?, others: List<Map<String,String>>): List<Map<String,String>> {
  val suffix = dialerLabel?.takeIf { it.isNotBlank() && it != "전화" && it != "기본 전화" }
  val name = if (suffix == null) "기본 전화" else "기본 전화 · $suffix"
  return listOf(mapOf("pkg" to PHONE, "name" to name)) + others
}

internal fun callTarget(phoneSelected: Boolean, cellular: Boolean, voip: Boolean,
                        selected: Map<Int,String>, inputs: List<Pair<Int,String>>) =
  if (cellular) PHONE.takeIf { phoneSelected } else communicationTarget(voip,selected,inputs)

internal class PhoneProblem(val label: String) : Exception(label)
internal fun requirePhone(ok: Boolean, reason: String) {
  if (!ok) throw PhoneProblem(reason)
}

/** 중복 출력이나 비어 있는 경로는 검사 성공으로 처리하지 않는다. */
internal class PhoneProbeState {
  var rate = 48000
    private set
  private var valid = 0

  fun observe(sent: Int, onlyPhone: Boolean, progressed: Boolean): Boolean {
    valid = if (sent > 0 && onlyPhone && progressed) valid + 1 else 0
    return valid >= 2
  }

  fun fallback(): Boolean {
    if (rate != 48000) return false
    rate = 16000
    valid = 0
    return true
  }
}
