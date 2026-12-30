package expo.modules.callvoice

import android.app.ActivityOptions
import android.content.Context
import android.content.Intent
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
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
  private var inCall = false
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
    VoiceWindow.current?.let { closing = it; it.finish() }
  }

  private fun dp(c: Context, n: Int) = (n * c.resources.displayMetrics.density).toInt()

  private fun ensure() {
    val c = context ?: return
    if (!windowOk || gaveUp || opening || !inCall) return
    val cur = VoiceWindow.current
    if (cur != null && closing !== cur) return
    opening = true
    runCatching {
      // 화면 맨 위 가운데, 상태 줄 바로 아래에 가늘고 납작하게 고정 (켜져 있기만 하면 됨, 12-30 하린님)
      req = pickTop(c); landedTop = -1
      val opts = ActivityOptions.makeBasic().setLaunchBounds(spot(c))
      c.startActivity(Intent(c, VoiceWindow::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION), opts.toBundle())
    }.onFailure { opening = false; mode = "overlay(launch-fail)" }
    main.postDelayed({ if (opening) { opening = false; mode = "overlay(slow)"; main.postDelayed({ ensure() }, 2000) } }, 5000)
  }

  internal fun attached(win: VoiceWindow) {
    opening = false
    if (!inCall) { closing = win; win.finish(); return }
    mode = "keeper req=$req"
  }

  // ── 막대 높이 찾기 (12-30 하린님: 더 올려). 통화마다 한 번, 지금까지 가장 높은 자리보다 더 위를 요청해 보고
  // 폰이 실제로 놓은 높이를 읽음. 더 높게 놓이면 그 자리를 기억, 아니면(1.0.19처럼 더 내려가면) 그 통화 시작에 곧바로
  // 기억한 자리(처음엔 1.0.18 자리 = 상단바 바로 아래)로 다시 띄우고 더 위는 다시 시도하지 않음. 요청·실제 높이는 통화 기록 win=에.
  private const val PREF = "keeper_pos"
  /** 이번에 요청한 위쪽 위치(px) */
  @Volatile var req = -1
  /** 이번 창이 실제로 놓인 위쪽 위치(px). 2초 자리 확인은 이 높이를 기준으로 봄 */
  @Volatile var landedTop = -1
  private var probing = false

  private fun statusBar(c: Context) = c.resources.getIdentifier("status_bar_height", "dimen", "android").let { if (it > 0) c.resources.getDimensionPixelSize(it) else dp(c, 24) }
  private fun prefs(c: Context) = c.getSharedPreferences(PREF, Context.MODE_PRIVATE)

  /** 이번 통화에서 요청할 위쪽 위치를 정함 */
  private fun pickTop(c: Context): Int {
    val sb = statusBar(c)
    val p = prefs(c)
    val bestReq = p.getInt("bestReq", sb)
    if (p.getBoolean("done", false)) { probing = false; return bestReq }
    // 상단바 높이의 3/4, 1/2, 1/4, 0 순서로 한 칸씩 위를 시도
    val next = listOf(sb * 3 / 4, sb / 2, sb / 4, 0).firstOrNull { it < bestReq }
    if (next == null) { p.edit().putBoolean("done", true).apply(); probing = false; return bestReq }
    probing = true
    return next
  }

  /** 창이 자리를 잡은 뒤(0.3초) 실제 높이를 받음 */
  internal fun landed(win: VoiceWindow, top: Int) {
    val c = context ?: return
    landedTop = top
    val p = prefs(c)
    val bestTop = p.getInt("bestTop", statusBar(c))
    mode = "keeper req=$req top=$top"
    if (!probing) return
    probing = false
    if (top < bestTop - 2) {
      p.edit().putInt("bestReq", req).putInt("bestTop", top).apply()
    } else {
      // 더 높아지지 않음 → 더 위는 그만 시도하고, 기억한 자리로 바로 다시 띄움 (통화 시작에 한 번만)
      p.edit().putBoolean("done", true).apply()
      if (top > bestTop + 2 && inCall) { mode = "keeper req=$req top=$top back"; closing = win; win.finish(); main.postDelayed({ ensure() }, 300) }
    }
  }

  /** 맨 위 가운데에서 벗어났으면(사용자가 끌었거나 폴드를 접고 폄) 그 자리로 다시 띄움 */
  internal fun recenter(win: VoiceWindow) {
    if (!inCall || opening) return
    closing = win; win.finish()
    main.postDelayed({ ensure() }, 500)
  }

  /** 막대 창이 있어야 할 자리 */
  internal fun spot(c: Context): Rect {
    val screen = c.getSystemService(WindowManager::class.java).currentWindowMetrics.bounds
    val w = dp(c, 48); val h = dp(c, 12)
    val top = if (req >= 0) req else statusBar(c)
    val left = (screen.width() - w) / 2
    return Rect(left, top, left + w, top + h)
  }

  internal fun refused() { windowOk = false; opening = false; mode = "overlay(refused)" }

  /** 창이 닫힘. 앱이 닫은 게 아니면(폰이 닫음) 잠깐 뒤 다시 띄움. 이유는 통화 기록에 */
  internal fun closed(win: VoiceWindow, why: String) {
    if (closing === win) { closing = null; if (!inCall) mode = "overlay"; return }
    if (!inCall) return
    val now = System.currentTimeMillis()
    losses.addLast(now)
    while (losses.isNotEmpty() && now - losses.first() > 10_000) losses.removeFirst()
    if (losses.size >= 3) { gaveUp = true; mode = "overlay(lost:$why)"; return }
    mode = "overlay(reopen:$why)"
    main.postDelayed({ ensure() }, 700)
  }
}
