package expo.modules.callvoice

import kotlin.math.abs

/** 화면 좌표에서 손잡이의 위치를 계산한다. 작은 창이 요청과 다른 위치에 고정돼도 반복 실행하지 않는다. */
internal class KeeperPlacement {
  private var retriedCenter: Int? = null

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
}
