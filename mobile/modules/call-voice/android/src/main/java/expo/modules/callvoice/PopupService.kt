package expo.modules.callvoice

import android.app.Service
import android.content.Intent
import android.os.Bundle
import android.os.IBinder
import android.os.Message
import android.os.Messenger

/**
 * 통화 팝업만 그리는 서비스. 앱 본 프로세스와 다른 프로세스(:popup)에서 돌아서,
 * 코어 지키기용 작은 창의 설정(투명, 손가락 통과)이 팝업에 섞이지 않게 완전히 분리 (12-30 하린님).
 * 통화 감시(CallWatch)가 show/end/hide를 보내고, 팝업에서 고른 것은 reply 메신저로 돌려줌.
 */
class PopupService : Service() {
  private var reply: Messenger? = null
  private val popup by lazy {
    VoicePopup(this, { epoch, enable ->
      send(SELECT, Bundle().apply { putInt("epoch", epoch); putBoolean("enable", enable) })
    }) { pkg -> send(CHOOSE, Bundle().apply { putString("pkg", pkg) }) }
  }

  private fun send(what: Int, data: Bundle) {
    runCatching { reply?.send(Message.obtain(null, what).apply { this.data = data }) }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    intent ?: return START_NOT_STICKY
    @Suppress("DEPRECATION")
    (intent.getParcelableExtra<Messenger>("reply"))?.let { reply = it }
    runCatching {
      when (intent.action) {
        "show" -> popup.show(intent.getStringExtra("pkg") ?: "", intent.getIntExtra("epoch", 0),
          intent.getBooleanExtra("converting", false), intent.getBooleanExtra("failed", false),
          intent.getStringExtra("label") ?: "", intent.getStringArrayListExtra("others").orEmpty())
        "end" -> popup.end()
        "hide" -> { popup.hide(); stopSelf() }
      }
    }
    return START_NOT_STICKY
  }

  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    runCatching { popup.screenChanged() }
  }

  override fun onDestroy() { runCatching { popup.hide() }; super.onDestroy() }
  override fun onBind(intent: Intent?): IBinder? = null

  companion object { const val SELECT = 1; const val CHOOSE = 2 }
}
