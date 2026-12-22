package expo.modules.callvoice

fun main() {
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
  println("통화 시작, 종료, 전환, 선택 앱 필터 검사 통과")
}
