package expo.modules.callvoice

import android.app.ActivityOptions
import android.content.Context
import android.content.Intent
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Handler
import android.os.Looper
import android.view.Display
import android.view.WindowInsets
import android.view.WindowManager

/**
 * 코어 지키기 전용 안 보이는 작은 창(VoiceWindow)을 맡음. 앱 본 프로세스(변환이 도는 곳)에 있음 (12-30 하린님).
 * 안드로이드는 화면 뒤 앱에서 빠른 코어 2개를 빼지만, 앱 창이 작은 창으로 떠 있으면 그 프로세스에 빠른 코어를 그대로 줌.
 * 통화 팝업은 다른 프로세스(PopupService)에서 따로 그려서, 이 창의 설정이 팝업에 섞이지 않게 함.
 */
internal object Keeper {
  /** 기록용: keeper=작은 창 떠 있음(코어 지킴), overlay(이유)=팝업만 */
  @Volatile var mode = "overlay"
  private val main = Handler(Looper.getMainLooper())
  private var context: Context? = null
  private var metricsContext: Context? = null
  private var placement = KeeperPlacement()
  private var inCall = false
  private val retry = Runnable { ensure() }
  private val timeout = Runnable {
    if (opening) {
      opening = false
      mode = "overlay(slow)"
      main.postDelayed(retry, 2000)
    }
  }
  /** 폰이 작은 창을 전체 화면으로만 띄우면 false (이번 실행 동안은 팝업만) */
  private var windowOk = true
  private var opening = false
  /** 앱이 직접 닫는 창 (닫힘 알림을 무시) */
  private var closing: VoiceWindow? = null
  /** 폰이 창을 닫은 시각들. 10초 안에 3번이면 이번 통화는 포기 */
  private val losses = ArrayDeque<Long>()
  private var gaveUp = false

  fun start(ctx: Context) {
    context = ctx.applicationContext
    inCall = true
    ensure()
  }

  fun stop() {
    inCall = false; gaveUp = false; losses.clear()
    main.removeCallbacks(retry)
    metricsContext = null
    placement = KeeperPlacement()
    VoiceWindow.current?.let { closing = it; it.finish() }
  }

  private fun dp(c: Context, n: Int) = (n * c.resources.displayMetrics.density).toInt()

  private fun ensure() {
    val c = context ?: return
    if (!windowOk || gaveUp || opening || !inCall) return
    // 통화 상태 갱신으로 start()가 다시 와도 창이 닫히는 동안과 재시도 대기 중에는 열지 않는다.
    if (VoiceWindow.current != null || closing != null || main.hasCallbacks(retry)) return
    opening = true
    runCatching {
      // 화면 맨 위 가운데, 상태 줄 바로 아래에 가늘고 납작하게 고정 (켜져 있기만 하면 됨, 12-30 하린님)
      // 앱 프로세스가 작은 창의 설정을 받아도 전체 표시 영역을 기준으로 계산한다.
      // 실제 오버레이를 추가하지 않고 기본 디스플레이의 측정용 Context만 통화 중 재사용한다.
      val ui = measure(c)
      val screen = ui.getSystemService(WindowManager::class.java).maximumWindowMetrics.bounds
      val w = dp(ui, 48)
      val left = placement.left(screen.left, screen.width(), w)
      req = topOf(ui)
      val bounds = Rect(left, req, left + w, req + dp(ui, 12))
      val opts = ActivityOptions.makeBasic().setLaunchBounds(bounds)
      c.startActivity(Intent(c, VoiceWindow::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION), opts.toBundle())
    }.onFailure { opening = false; mode = "overlay(launch-fail)" }
    if (opening) main.postDelayed(timeout, 5000)
  }

  private fun measure(c: Context) = metricsContext ?: run {
    val display = checkNotNull(c.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY))
    c.createDisplayContext(display).createWindowContext(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, null)
      .also { metricsContext = it }
  }

  internal fun attached(win: VoiceWindow) {
    main.removeCallbacks(timeout)
    main.removeCallbacks(retry)
    opening = false
    if (!inCall) { closing = win; win.finish(); return }
    mode = "keeper req=$req"
  }

  // ── 막대 높이 (12-30 하린님: 내려갔다 올라갔다 하지 않게). 상단바 높이로 띄우고, 폰이 통화 중(접고 펼 때 등) 내려놓으면 다시 맨 위로 올림.
  // 105px(상단바보다 위)로 요청하면 폰이 158px로 내려놓아서, 110px로 다시 띄우느라 통화 시작마다 오르내렸음 (1.0.23 기록).
  /** 이번에 요청한 위쪽 위치(px) */
  private var req = -1

  private fun statusBar(c: Context) = c.resources.getIdentifier("status_bar_height", "dimen", "android").let { if (it > 0) c.resources.getDimensionPixelSize(it) else dp(c, 24) }

  /** 지금 화면에서 손잡이를 둘 맨 위: 상단바 바로 아래. 이보다 위로 요청하면 폰이 48px쯤 아래로 내려놓음 */
  private fun topOf(ui: Context): Int {
    val m = ui.getSystemService(WindowManager::class.java).maximumWindowMetrics
    return m.bounds.top + maxOf(statusBar(ui), m.windowInsets.getInsetsIgnoringVisibility(WindowInsets.Type.statusBars()).top)
  }

  internal fun checkPosition(win: VoiceWindow) {
    if (!inCall || opening || closing != null || VoiceWindow.current !== win) return
    val wm = win.windowManager
    val actual = wm.currentWindowMetrics.bounds
    val target = wm.maximumWindowMetrics.bounds.centerX()
    val tolerance = 24 * win.resources.displayMetrics.density
    val x = actual.centerX()
    mode = "keeper req=$req top=${actual.top} x=$x target=$target"
    val low = placement.shouldRaise(target, actual.top, topOf(measure(win.applicationContext)))
    if (low || placement.shouldRecenter(x, target, actual.top, actual.top, tolerance)) {
      closing = win
      win.finish()
    }
  }

  internal fun refused() {
    main.removeCallbacks(timeout)
    windowOk = false; opening = false; mode = "overlay(refused)"
  }

  /** 창이 닫힘. 앱이 닫은 게 아니면(폰이 닫음) 잠깐 뒤 다시 띄움. 이유는 통화 기록에 */
  internal fun closed(win: VoiceWindow, why: String) {
    if (closing === win) {
      closing = null
      if (inCall) main.postDelayed(retry, 800) else mode = "overlay"
      return
    }
    if (!inCall) return
    val now = System.currentTimeMillis()
    losses.addLast(now)
    while (losses.isNotEmpty() && now - losses.first() > 10_000) losses.removeFirst()
    if (losses.size >= 3) { gaveUp = true; mode = "overlay(lost:$why)"; return }
    mode = "overlay(reopen:$why)"
    main.postDelayed(retry, 700)
  }
}
