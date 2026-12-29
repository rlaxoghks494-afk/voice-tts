package expo.modules.callvoice

import android.app.Activity
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.view.WindowManager

/**
 * 코어 지키기 전용 안 보이는 작은 앱 창 (12-30 하린님).
 * 안드로이드는 화면 뒤 앱에서 빠른 코어 2개를 빼지만, 앱 창이 작은 창으로 떠 있으면 빠른 코어를 그대로 줘요.
 * 보고 만지는 건 예전 팝업이고, 이 창은 구석에 완전히 투명하게, 손가락이 통과하게 떠 있기만 해요.
 * 폰이 작은 창으로 띄우지 않으면(전체 화면으로 뜨면) 바로 닫아요.
 */
class VoiceWindow : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
    window.attributes = window.attributes.apply { alpha = 0f }
    window.addFlags(WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE)
    if (android.os.Build.VERSION.SDK_INT >= 35) runCatching {
      window.insetsController?.setSystemBarsAppearance(
        android.view.WindowInsetsController.APPEARANCE_TRANSPARENT_CAPTION_BAR_BACKGROUND,
        android.view.WindowInsetsController.APPEARANCE_TRANSPARENT_CAPTION_BAR_BACKGROUND)
    }
    val popup = VoicePopup.active
    if (popup == null || !isInMultiWindowMode) {
      popup?.windowRefused()
      finish(); return
    }
    current = this
    popup.attachWindow(this)
  }

  /** 작은 창이 전체 화면으로 바뀌면(사용자가 키움 등) 다른 앱을 가리지 않게 닫음 */
  override fun onMultiWindowModeChanged(isInMultiWindowMode: Boolean, newConfig: android.content.res.Configuration) {
    super.onMultiWindowModeChanged(isInMultiWindowMode, newConfig)
    if (!isInMultiWindowMode) { why = "fullscreen"; finish() }
  }

  private var why = ""

  override fun onDestroy() {
    if (current === this) {
      current = null
      val reason = why.ifEmpty { if (isChangingConfigurations) "recreate" else if (isFinishing) "finish" else "system" }
      VoicePopup.active?.windowClosed(this, reason)
    }
    super.onDestroy()
  }

  companion object { @Volatile var current: VoiceWindow? = null }
}
