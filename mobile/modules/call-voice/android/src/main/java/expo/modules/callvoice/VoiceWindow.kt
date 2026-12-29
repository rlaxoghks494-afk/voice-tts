package expo.modules.callvoice

import android.app.Activity
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle

/**
 * 통화 팝업과 똑같이 생긴 작은 앱 창 (삼성 팝업 화면처럼 뜸).
 * 안드로이드는 화면 뒤 앱에서 빠른 코어 2개를 빼지만, 앱 창이 작은 창으로 떠 있으면 빠른 코어를 그대로 줘요.
 * 폰이 작은 창으로 띄우지 않으면(전체 화면으로 뜨면) 바로 닫고 예전 팝업을 씁니다.
 */
class VoiceWindow : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
    window.attributes = window.attributes.apply { alpha = 0.7f } // 팝업처럼 투명도 70%
    // 삼성 작은 창 위의 손잡이 줄을 투명하게 (안드로이드 15+, 되는 폰에서만). 안 되면 줄 아래에 그림
    if (android.os.Build.VERSION.SDK_INT >= 35) runCatching {
      window.insetsController?.setSystemBarsAppearance(
        android.view.WindowInsetsController.APPEARANCE_TRANSPARENT_CAPTION_BAR_BACKGROUND,
        android.view.WindowInsetsController.APPEARANCE_TRANSPARENT_CAPTION_BAR_BACKGROUND)
    }
    window.setDecorFitsSystemWindows(false)
    val popup = VoicePopup.active
    if (popup == null || !isInMultiWindowMode) {
      popup?.windowRefused()
      finish(); return
    }
    current = this
    popup.attachWindow(this)
  }

  override fun onDestroy() {
    if (current === this) { current = null; VoicePopup.active?.windowClosed(this) }
    super.onDestroy()
  }

  companion object { @Volatile var current: VoiceWindow? = null }
}
