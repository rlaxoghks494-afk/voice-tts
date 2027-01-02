package expo.modules.callvoice

import kotlin.math.abs

/** 화면 좌표에서 손잡이의 위치를 계산한다. 작은 창이 요청과 다른 위치에 고정돼도 반복 실행하지 않는다. */
internal class KeeperPlacement {
  private var retriedCenter: Int? = null
  private var raisedFor: Int? = null
  private var raises = 0

  fun left(screenLeft: Int, screenWidth: Int, width: Int): Int =
    screenLeft + (screenWidth - width).coerceAtLeast(0) / 2

  fun shouldRecenter(center: Int, target: Int, top: Int, settledTop: Int, tolerance: Float): Boolean {
    if (abs(center - target) <= tolerance && abs(top - settledTop) <= tolerance) {
      retriedCenter = null
      return false
    }
    // 정상 위치로 돌아오거나 접기·펼치기로 목표가 바뀌기 전에는 한 번만 시도한다.
    if (retriedCenter == target) return false
    retriedCenter = target
    return true
  }

  /** 폰이 손잡이를 맨 위보다 내려놓았으면 true. 다시 띄워도 또 내려오면 화면마다 두 번까지만 (계속 깜빡이지 않게) */
  fun shouldRaise(target: Int, top: Int, wanted: Int): Boolean {
    if (raisedFor != target) { raisedFor = target; raises = 0 }
    if (top - wanted <= 2) { raises = 0; return false }
    if (raises >= 2) return false
    raises++
    return true
  }
}
