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

private fun testPhoneMute() {
  var mode = 0
  val writes = mutableListOf<Int>()
  val control = PhoneMute({ mode }, { writes.add(it); mode = it })
  control.arm(0)
  check(mode == 1 && control.owned)
  control.renew(2000)
  check(!control.expired(4499) && control.expired(4500))
  check(runCatching { control.renew(4500) }.isFailure)
  control.restore()
  control.restore()
  check(mode == 0 && !control.owned && writes == listOf(1,0))
  mode = 2
  check(runCatching { control.arm(5000) }.isFailure && writes.size == 2)
  mode = 0
  control.arm(6000)
  mode = 2
  check(runCatching { control.verify() }.isFailure)
  check(runCatching { control.restore() }.isFailure && mode == 2)
  check(!control.owned && writes == listOf(1,0,1))
  mode = 0
  val partial = PhoneMute({ mode }, { mode = it; if (it == 1) error("응답 오류") })
  check(runCatching { partial.arm(8000) }.isFailure && mode == 0 && !partial.owned)
  val ignored = PhoneMute({ 0 }, {})
  check(runCatching { ignored.arm(9000) }.isFailure && !ignored.owned)
  var restored = false
  val retry = PhoneMute({ mode }, { if (it == 1 || restored) mode = it })
  retry.arm(10000)
  check(runCatching { retry.restore() }.isFailure && retry.owned)
  restored = true
  retry.restore()
  check(!retry.owned && mode == 0)
  println("송신 설정 충돌, 적용 실패, 연결 만료, 복구 재시도 검사 통과")
}

fun main() {
  testPhoneMute()
  testPhoneStatus()
  val apps = mapOf(10001 to "a", 10002 to "b")
  val mic = listOf(10001 to "a")
  check(communicationTarget(true, apps, mic) == "a")
  check(communicationTarget(false, apps, mic) == null)
  check(communicationTarget(true, apps, mic + (10002 to "b")) == "a") // 둘이면 먼저 연 앱
  check(communicationTarget(true, apps, listOf(10002 to "b") + mic, "a") == "a") // 처음 잡은 앱 우선
  check(communicationTarget(true, apps, listOf(10001 to "b")) == null)
  check(communicationTarget(true, apps, listOf(10003 to "other")) == null)
  check(communicationTarget(true, apps, mic + (10003 to "other")) == "a") // 다른 녹음 앱이 같이 써도 찾음
  check(communicationTarget(true, apps + (10004 to "com.sec.android.app.voicenote"), mic + (10004 to "com.sec.android.app.voicenote")) == "a")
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
