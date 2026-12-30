package expo.modules.callvoice

/**
 * 통화 팝업 자리. 동그라미 자리는 접은 화면과 펼친 화면마다 따로 기억하고,
 * 펼친 창을 끌어 옮긴 자리는 접을 때까지만 쓴다 (12-30 하린님).
 */
internal class PopupSpots(private val read: (String) -> Int?, private val write: (String, Int) -> Unit,
                          private val defaultX: Int, private val defaultY: Int) {
  private var card: Pair<Int, Int>? = null
  private var cardScreen = ""

  /** 돌려도 같은 화면이면 같은 이름 */
  fun screen(width: Int, height: Int) = "${minOf(width, height)}x${maxOf(width, height)}"

  /** 이 화면에서 옮긴 적이 없으면 예전 버전이 저장한 자리, 그것도 없으면 처음 자리 */
  private fun bubble(screen: String) =
    (read("lx_$screen") ?: read("lx") ?: defaultX) to (read("ly_$screen") ?: read("ly") ?: defaultY)

  fun at(screen: String, expanded: Boolean): Pair<Int, Int> {
    if (!expanded || cardScreen != screen) card = null
    return card ?: bubble(screen)
  }

  fun moved(screen: String, expanded: Boolean, x: Int, y: Int) {
    if (expanded) { card = x to y; cardScreen = screen }
    else { write("lx_$screen", x); write("ly_$screen", y) }
  }

  /** 접거나 통화가 끝나면 펼친 창을 옮긴 자리는 잊음 */
  fun closeCard() { card = null }
}
