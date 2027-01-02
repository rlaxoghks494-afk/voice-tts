package expo.modules.callvoice

import android.app.Activity
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.view.WindowManager

/**
 * 코어 지키기 전용 안 보이는 작은 앱 창 (12-30 하린님).
 * 안드로이드는 화면 뒤 앱에서 빠른 코어 2개를 빼지만, 앱 창이 작은 창으로 떠 있으면 빠른 코어를 그대로 줘요.
 * 보고 만지는 건 예전 팝업(다른 프로세스)이고, 이 창은 상단 중앙에 완전히 투명하게, 손가락이 통과하게 떠 있기만 해요.
 * 폰이 작은 창으로 띄우지 않으면(전체 화면으로 뜨면) 바로 닫아요.
 */
class VoiceWindow : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
    // 0이면 안 됨: 안드로이드가 0인 창에는 입력을 주지 않는데, 이 창이 입력 대상으로 잡히면 5초씩 화면 전체의 입력이 멈춤 (12-31 유인나님).
    // 배경이 투명하고 아무것도 그리지 않아서 0.01이어도 눈에 보이지 않음
    window.attributes = window.attributes.apply { alpha = 0.01f }
    // Activity가 입력 대상일 때 키 포커스를 차단하면 no-focused-window ANR이 발생할 수 있다.
    // 터치는 계속 통과시키고, 별도 프로세스의 마이크 오버레이 설정은 바꾸지 않는다.
    window.addFlags(WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL)
    if (android.os.Build.VERSION.SDK_INT >= 35) runCatching {
      window.insetsController?.setSystemBarsAppearance(
        android.view.WindowInsetsController.APPEARANCE_TRANSPARENT_CAPTION_BAR_BACKGROUND,
        android.view.WindowInsetsController.APPEARANCE_TRANSPARENT_CAPTION_BAR_BACKGROUND)
    }
    // 가상 폰 시험용: 통화 없이도 떠 있게
    if (intent.getBooleanExtra("selftest", false)) { current = this; Keeper.mode = "keeper(test)"; return }
    if (!isInMultiWindowMode) {
      Keeper.refused()
      finish(); return
    }
    current = this
    Keeper.attached(this)
    main.postDelayed(check, 1500)
  }

  private val main = android.os.Handler(android.os.Looper.getMainLooper())
  /** 2초마다 자리 확인: 가운데에서 24dp 넘게 벗어나거나 맨 위보다 내려오면 다시 그 자리로 */
  private val check = object : Runnable {
    override fun run() {
      if (current !== this@VoiceWindow || isFinishing) return
      Keeper.checkPosition(this@VoiceWindow)
      if (!isFinishing) main.postDelayed(this, 2000)
    }
  }

  /** 접거나 펴면 다음 2초 확인을 기다리지 않고 바로 자리 확인 */
  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    if (current !== this || isFinishing || intent.getBooleanExtra("selftest", false)) return
    main.removeCallbacks(check)
    main.postDelayed(check, 700)
  }

  /** 작은 창이 전체 화면으로 바뀌면(사용자가 키움 등) 다른 앱을 가리지 않게 닫음 */
  override fun onMultiWindowModeChanged(isInMultiWindowMode: Boolean, newConfig: android.content.res.Configuration) {
    super.onMultiWindowModeChanged(isInMultiWindowMode, newConfig)
    if (!isInMultiWindowMode) { why = "fullscreen"; finish() }
  }

  private var why = ""

  override fun onDestroy() {
    main.removeCallbacksAndMessages(null)
    if (current === this) {
      current = null
      val reason = why.ifEmpty { if (isChangingConfigurations) "recreate" else if (isFinishing) "finish" else "system" }
      Keeper.closed(this, reason)
    }
    super.onDestroy()
  }

  companion object { @Volatile var current: VoiceWindow? = null }
}
