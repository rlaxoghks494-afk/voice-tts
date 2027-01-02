package expo.modules.callvoice

/** Android 없이 KeeperPlacement.kt와 함께 컴파일해서 실행한다. */
fun main() {
  val p = KeeperPlacement()
  // 보고된 커버 화면과 같은 비율의 예시. 작은 창 자체의 폭으로 계산하면 0이 된다.
  check(p.left(0, 972, 89) == 441)
  check(p.left(64, 972, 89) == 505)
  fun move(x: Int, target: Int = 486, top: Int = 105) =
    p.shouldRecenter(x, target, top, 105, 44f)
  check(!move(485))
  check(!move(442))
  check(move(44))
  repeat(30) { check(!move(44)) }
  check(move(44, 900))
  check(!move(900, 900))
  check(move(900, 486))
  check(!move(486))
  check(move(486, top = 158))
  check(!move(486, top = 158))
  check(!move(486))
  check(move(44))
  // 맨 위(110)보다 내려오면 다시 올리고, 계속 내려오면 화면마다 두 번에서 멈춘다.
  check(!p.shouldRaise(1224, 110, 110))
  check(!p.shouldRaise(1224, 105, 110))
  check(p.shouldRaise(1224, 160, 110))
  check(p.shouldRaise(1224, 160, 110))
  repeat(30) { check(!p.shouldRaise(1224, 160, 110)) }
  check(p.shouldRaise(624, 171, 110))
  check(!p.shouldRaise(624, 110, 110))
  check(p.shouldRaise(624, 171, 110))
  for (origin in listOf(0, 64)) for (width in 320..2400) for (w in listOf(88, 89, 96, 120, 144)) {
    val x = p.left(origin, width, w)
    check(kotlin.math.abs((2 * x + w) - (2 * origin + width)) <= 1)
  }
  println("위치 계산 20810개와 반복 보정, 목표 변경, 이동, 재정렬 검사 통과")
}
