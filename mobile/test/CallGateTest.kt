package expo.modules.callvoice

private class TestTelecom {
  var active = true
  var denied = false
  var emergencyReads = 0
  var urgent: () -> Boolean? = { false }
  fun isInManagedCall(pkg: String, tag: String?): Boolean {
    check(pkg == "com.android.shell" && tag == null)
    if (denied) throw SecurityException("비공개 정보")
    return active
  }
  fun isInEmergencyCall(): Boolean? {
    emergencyReads++
    return urgent()
  }
}

private fun testPhoneStatus() {
  fun rejects(label: String, action: () -> Unit) {
    val problem = runCatching(action).exceptionOrNull()
    check(problem is PhoneProblem && problem.label == label) { "예상한 중단 사유 $label, 결과 $problem" }
  }
  val caller = "com.android.shell"
  val phone = TestTelecom()
  var connections = 0
  val status = PhoneCallStatus(caller) { connections++; TestTelecom::class.java to phone }
  rejects("기본 전화 통화 모드가 바뀌었습니다") { status.check(false) }
  check(connections == 0)
  rejects("전화 서비스 · 응답 없음") { PhoneCallStatus(caller) { null }.check(true) }
  rejects("전화 서비스 · 권한 거부") { PhoneCallStatus(caller) { throw SecurityException() }.check(true) }
  rejects("통화 상태 · 기능 접근 불가") { PhoneCallStatus(caller) { Any::class.java to Any() }.check(true) }
  phone.denied = true
  rejects("통화 상태 · 권한 거부") { status.check(true) }
  phone.denied = false
  phone.active = false
  rejects("시스템에서 진행 중인 전화를 찾지 못했습니다") { status.check(true) }
  check(phone.emergencyReads == 0)
  phone.active = true
  status.check(true)
  phone.urgent = { throw java.io.IOException("서비스 연결 종료") }
  rejects("긴급 통화 여부 · 조회 실패") { status.check(true) }
  phone.urgent = { throw SecurityException("비공개 정보") }
  rejects("긴급 통화 여부 · 권한 거부") { status.check(true) }
  phone.urgent = { null }
  rejects("긴급 통화 여부 · 응답 없음") { status.check(true) }
  phone.urgent = { true }
  rejects("긴급 통화로 확인되어 검사를 중지했습니다") { status.check(true) }
  check(connections == 1 && phone.emergencyReads == 5)
  println("전화 서비스 호출자, 상태 재확인, 권한 거부, 연결 종료, 긴급 통화 검사 통과")
}

fun main() {
  testPhoneStatus()
  val apps = mapOf(10001 to "a", 10002 to "b")
  val mic = listOf(10001 to "a")
  check(communicationTarget(true, apps, mic) == "a")
  check(communicationTarget(false, apps, mic) == null)
  check(communicationTarget(true, apps, mic + (10002 to "b")) == null)
  check(communicationTarget(true, apps, listOf(10001 to "b")) == null)
  check(communicationTarget(true, apps, listOf(10003 to "other")) == null)
  val gate = CallGate()
  check(!gate.select(0,true))
  check(gate.detect("a") && !gate.converting)
  check(gate.select(gate.epoch,true))
  val old = gate.epoch
  check(!gate.detect("a") && gate.accepts(old))
  check(gate.select(old,false) && !gate.accepts(old))
  check(!gate.select(old,true))
  check(gate.select(gate.epoch,true))
  check(gate.detect(null) && !gate.converting)
  check(gate.detect("a") && !gate.converting)
  check(gate.select(gate.epoch,true) && gate.detect("b") && !gate.converting)
  check(gate.detect("a", setOf(21)))
  check(gate.select(gate.epoch,true))
  check(!gate.detect("a", setOf(21)) && gate.converting)
  check(gate.detect("a", setOf(22)) && !gate.converting)
  check(phoneChoices(null,emptyList()).single() == mapOf("name" to "기본 전화","pkg" to PHONE))
  val entry = mapOf("name" to "인터넷 전화","pkg" to "a")
  val choices = phoneChoices("삼성 전화",listOf(entry))
  check(choices.first()["name"] == "기본 전화 · 삼성 전화" && choices.last() == entry)
  check(callTarget(true,true,false,emptyMap(),emptyList()) == PHONE)
  check(callTarget(false,true,true,apps,mic) == null)
  check(callTarget(true,false,true,apps,mic) == "a")
  check(callTarget(true,false,false,apps,mic) == null)
  check(gate.detect(PHONE) && !gate.converting)
  check(gate.select(gate.epoch,true))
  val phoneEpoch = gate.epoch
  check(!gate.detect(PHONE) && gate.accepts(phoneEpoch))
  check(gate.detect(null) && gate.detect(PHONE) && !gate.converting)
  check(!gate.accepts(phoneEpoch) && !gate.select(phoneEpoch,true))
  val probe = PhoneProbeState()
  check(probe.rate == 48000)
  check(!probe.observe(0,true,true))
  check(!probe.observe(320,true,false))
  check(!probe.observe(320,true,true))
  check(!probe.observe(320,false,true))
  check(!probe.observe(320,true,true))
  check(probe.fallback() && probe.rate == 16000)
  check(!probe.observe(320,true,true))
  check(probe.observe(320,true,true))
  check(!probe.fallback())
  println("송신 경로, 무음 출력 진행, 주파수 전환 검사 통과")
  println("기본 전화 목록, 통화별 초기화, 이전 응답 폐기, 인터넷 전화 필터 검사 통과")
}
