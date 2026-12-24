package expo.modules.callvoice

import java.lang.reflect.InvocationTargetException

internal const val PHONE = "@phone"

// 통신사 통화는 전화 앱의 마이크 UID에 속하지 않는다.
internal fun phoneChoices(dialerLabel: String?, others: List<Map<String,String>>): List<Map<String,String>> {
  val suffix = dialerLabel?.takeIf { it.isNotBlank() && it != "전화" && it != "기본 전화" }
  val name = if (suffix == null) "기본 전화" else "기본 전화 · $suffix"
  return listOf(mapOf("pkg" to PHONE, "name" to name)) + others
}

internal fun callTarget(phoneSelected: Boolean, cellular: Boolean, voip: Boolean,
                        selected: Map<Int,String>, inputs: List<Pair<Int,String>>, current: String? = null) =
  if (cellular) PHONE.takeIf { phoneSelected } else communicationTarget(voip,selected,inputs,current)

internal class PhoneProblem(val label: String) : Exception(label)
internal fun requirePhone(ok: Boolean, reason: String) {
  if (!ok) throw PhoneProblem(reason)
}

// 통신 오류를 '긴급 통화 아님'으로 해석하지 않는다. 예외 원문에는 개인정보가 있을 수 있다.
internal inline fun <T : Any> phoneQuery(stage: String, read: () -> T?): T {
  val value = try { read() } catch (e: Exception) {
    val cause = if (e is InvocationTargetException) e.targetException else e
    val reason = when (cause) {
      is SecurityException -> "권한 거부"
      is ReflectiveOperationException -> "기능 접근 불가"
      else -> "조회 실패"
    }
    throw PhoneProblem("$stage · $reason")
  }
  return value ?: throw PhoneProblem("$stage · 응답 없음")
}

internal class PhoneCallStatus(private val caller: String, private val connect: () -> Pair<Class<*>, Any>?) {
  private val connection by lazy { phoneQuery("전화 서비스", connect) }
  private val managed by lazy {
    connection.first.getMethod("isInManagedCall", String::class.java, String::class.java)
  }
  private val emergency by lazy { connection.first.getMethod("isInEmergencyCall") }

  fun check(inCall: Boolean) {
    requirePhone(inCall, "기본 전화 통화 모드가 바뀌었습니다")
    val service = connection.second
    val active = phoneQuery("통화 상태") { managed.invoke(service, caller, null) as? Boolean }
    requirePhone(active, "시스템에서 진행 중인 전화를 찾지 못했습니다")
    val urgent = phoneQuery("긴급 통화 여부") { emergency.invoke(service) as? Boolean }
    requirePhone(!urgent, "긴급 통화로 확인되어 검사를 중지했습니다")
  }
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
