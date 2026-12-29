package expo.modules.callvoice

import android.app.ActivityOptions
import android.content.Context
import android.content.Intent
import android.graphics.PixelFormat
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.graphics.drawable.GradientDrawable
import android.view.*
import android.widget.*

internal class VoicePopup(private val context: Context, val select: (Int,Boolean) -> Unit, val choose: (String) -> Unit) {
  private val window = context.getSystemService(WindowManager::class.java)
  private fun dp(n: Int) = (n * context.resources.displayMetrics.density).toInt()
  // 보고 만지는 건 예전 팝업 (손잡이 없음, 끌어서 옮기기). 자리는 팝업 왼쪽 위 모서리 하나로 기억 (12-30 하린님)
  private val windowParams = WindowManager.LayoutParams(-2,-2,WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
    PixelFormat.TRANSLUCENT).apply {
      gravity = Gravity.TOP or Gravity.LEFT
      x = place.getInt("lx", dp(16)); y = place.getInt("ly", dp(64))
      alpha = 0.7f // 뒤 화면이 비쳐 보이게 (투명도 70%)
    }
  private val place get() = context.getSharedPreferences("voice_popup",0)
  private var view: View? = null
  /** 작은 동그라미(접힘)로 떠 있다가 누르면 펼쳐짐. 다시 보여 줄 때도 상태를 기억 */
  private var expanded = false
  private var last: (() -> Unit)? = null
  /** 지금 팝업을 띄운 통화 앱. 새 통화가 시작되면 펼친 상태로 띄웁니다 */
  private var shownFor: String? = null

  /** 통화가 끝나면 닫고, 다음 통화는 펼친 상태로 시작 */
  fun end() { hide(); shownFor = null; keeperGaveUp = false; keeperLosses.clear() }

  // ---- 안 보이는 작은 창(VoiceWindow): 코어 지키기 전용 ----
  // 안드로이드는 화면 뒤 앱에서 빠른 코어 2개를 빼지만, 앱 창이 작은 창으로 떠 있으면 그대로 줌.
  // 통화 동안 화면 구석에 투명하게, 손가락이 통과하게 한 번만 띄우고 접기·펼치기로는 다시 띄우지 않음.
  private val main = Handler(Looper.getMainLooper())
  /** 폰이 작은 창을 전체 화면으로만 띄우면 false (이번 실행 동안은 팝업만) */
  private var windowOk = true
  private var opening = false
  /** 앱이 직접 닫는 창 (닫힘 알림을 무시) */
  private var closing: VoiceWindow? = null
  /** 폰이 창을 닫은 시각들. 10초 안에 3번이면 이번 통화는 포기 */
  private val keeperLosses = ArrayDeque<Long>()
  private var keeperGaveUp = false

  private fun ensureKeeper() {
    if (!windowOk || keeperGaveUp || opening || shownFor == null) return
    val cur = VoiceWindow.current
    if (cur != null && closing !== cur) return
    opening = true
    runCatching {
      val screen = window.currentWindowMetrics.bounds
      val s = dp(30)
      // 왼쪽 아래 구석 (내비게이션 줄 위)
      val top = (screen.height() - s - dp(96)).coerceAtLeast(0)
      val opts = ActivityOptions.makeBasic().setLaunchBounds(Rect(0, top, s, top + s))
      context.startActivity(Intent(context, VoiceWindow::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION), opts.toBundle())
    }.onFailure { opening = false; mode = "overlay(launch-fail)" }
    // 5초 안에 안 뜨면 한 번 더 (그래도 안 뜨면 다음 팝업 갱신 때 다시)
    main.postDelayed({ if (opening) { opening = false; mode = "overlay(slow)" } }, 5000)
  }

  /** 작은 창이 떴음 */
  internal fun attachWindow(win: VoiceWindow) {
    opening = false
    if (shownFor == null) { closing = win; win.finish(); return }
    mode = "keeper"
  }

  /** 전체 화면으로 떴음: 이번 실행 동안은 팝업만 */
  internal fun windowRefused() {
    windowOk = false; opening = false; mode = "overlay(refused)"
  }

  /** 창이 닫힘. 앱이 닫은 게 아니면(폰이 닫음) 잠깐 뒤 다시 띄움. 이유는 통화 기록에 */
  internal fun windowClosed(win: VoiceWindow, why: String) {
    if (closing === win) { closing = null; return }
    if (shownFor == null) return
    val now = System.currentTimeMillis()
    keeperLosses.addLast(now)
    while (keeperLosses.isNotEmpty() && now - keeperLosses.first() > 10_000) keeperLosses.removeFirst()
    if (keeperLosses.size >= 3) { keeperGaveUp = true; mode = "overlay(lost:$why)"; return }
    mode = "overlay(reopen:$why)"
    main.postDelayed({ ensureKeeper() }, 700)
  }

  private fun closeWindow() {
    VoiceWindow.current?.let { closing = it; it.finish() }
  }

  /** 끌면 옮기고, 거의 안 움직이고 떼면 누른 것으로 봄. 자리는 왼쪽 위 모서리 기준, 화면 밖으로는 안 나감 */
  private fun draggable(v: View, target: () -> View, onTap: () -> Unit) {
    var dx = 0; var dy = 0; var sx = 0f; var sy = 0f; var moved = false
    v.setOnTouchListener { _, e ->
      when (e.actionMasked) {
        MotionEvent.ACTION_DOWN -> { dx = windowParams.x - e.rawX.toInt(); dy = windowParams.y - e.rawY.toInt(); sx = e.rawX; sy = e.rawY; moved = false }
        MotionEvent.ACTION_MOVE -> {
          if (Math.abs(e.rawX - sx) + Math.abs(e.rawY - sy) > dp(8)) moved = true
          if (moved) {
            val box = target()
            val bounds = window.currentWindowMetrics.bounds
            windowParams.x = (e.rawX.toInt()+dx).coerceIn(0,(bounds.width()-box.width).coerceAtLeast(0))
            windowParams.y = (e.rawY.toInt()+dy).coerceIn(0,(bounds.height()-box.height).coerceAtLeast(0))
            val lp = WindowManager.LayoutParams().apply { copyFrom(box.layoutParams as WindowManager.LayoutParams); x = windowParams.x; y = windowParams.y }
            runCatching { window.updateViewLayout(box,lp) }
          }
        }
        MotionEvent.ACTION_UP -> if (!moved) onTap() else place.edit().putInt("lx",windowParams.x).putInt("ly",windowParams.y).apply()
      }
      true
    }
  }

  private fun name(pkg: String) = if (pkg == PHONE) "기본 전화" else runCatching {
    context.packageManager.run { getApplicationLabel(getApplicationInfo(pkg,0)).toString() }
  }.getOrDefault(pkg)

  private fun overlayHide() { view?.let { window.removeViewImmediate(it) }; view = null }
  fun hide() { overlayHide(); closeWindow() }

  private var pkg = ""; private var epoch = 0; private var converting = false; private var failed = false
  private var label = ""; private var others: List<String> = emptyList()

  fun show(pkg: String, epoch: Int, converting: Boolean, failed: Boolean, label: String, others: List<String> = emptyList()) {
    active = this
    last = { show(pkg, epoch, converting, failed, label, others) }
    if (pkg != shownFor) { shownFor = pkg; expanded = true } // 통화 시작: 펼쳐서 바로 고를 수 있게
    this.pkg = pkg; this.epoch = epoch; this.converting = converting; this.failed = failed; this.label = label; this.others = others
    overlayHide()
    val v = content(context, true)
    // 펼친 카드가 화면 밖으로 나가면 안쪽으로 (자리 기억은 그대로)
    val screen = window.currentWindowMetrics.bounds
    v.measure(View.MeasureSpec.makeMeasureSpec(screen.width(), View.MeasureSpec.AT_MOST), View.MeasureSpec.UNSPECIFIED)
    val w = if (expanded) v.measuredWidth else dp(30); val h = if (expanded) v.measuredHeight else dp(30)
    val lp = WindowManager.LayoutParams().apply {
      copyFrom(windowParams)
      if (!expanded) { width = dp(30); height = dp(30) }
      x = windowParams.x.coerceIn(0, (screen.width() - w).coerceAtLeast(0))
      y = windowParams.y.coerceIn(0, (screen.height() - h).coerceAtLeast(0))
    }
    window.addView(v, lp)
    view = v
    ensureKeeper()
  }

  /** 팝업 모양 (예전 팝업과 작은 창이 같이 씀). overlay=true면 끌어서 옮기기 */
  private fun content(context: Context, overlay: Boolean): View {
    if (!expanded) {
      // 글자 대신 마이크 아이콘. 색으로 상태를 보여 줍니다 (회색=내 목소리, 파랑=변환, 주황=문제)
      val bubble = ImageView(context).apply {
        setImageResource(android.R.drawable.ic_btn_speak_now)
        imageTintList = android.content.res.ColorStateList.valueOf(-1)
        scaleType = ImageView.ScaleType.CENTER_INSIDE
        // 크기: 예전(42dp)의 70% 정도
        val pad = dp(6)
        setPadding(pad, pad, pad, pad)
        contentDescription = if (converting) "변환 목소리" else "내 목소리"
        background = GradientDrawable().apply {
          shape = GradientDrawable.OVAL
          setColor(when { failed -> 0xffc0573a.toInt(); converting -> 0xff2462d3.toInt(); else -> 0xff33445d.toInt() })
          setStroke(dp(2), 0x66ffffff)
        }
      }
      if (overlay) draggable(bubble, { bubble }) { expanded = true; last?.invoke() }
      else bubble.setOnClickListener { expanded = true; last?.invoke() }
      if (!overlay) bubble.layoutParams = ViewGroup.LayoutParams(dp(30), dp(30))
      return bubble
    }
    val title = name(pkg)
    val box = LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(dp(12),dp(8),dp(12),dp(8))
      background = GradientDrawable().apply { setColor(0xff142137.toInt()); cornerRadius = dp(18).toFloat() }
    }
    val header = TextView(context).apply {
      text = "⠿   " + title + "\n" + label
      textSize = 14f
      maxWidth = dp(254)
      setTextColor(if (failed) 0xffffbc9a.toInt() else -1)
      setPadding(0,dp(4),0,dp(8))
    }
    if (overlay) draggable(header, { box }) { expanded = false; last?.invoke() }
    else header.setOnClickListener { expanded = false; last?.invoke() }
    header.text = header.text.toString().replaceFirst("⠿   ", "⠿  ▾ ")
    box.addView(header)
    val probeOnly = pkg == PHONE && !supportsPhoneVoice()
    val row = LinearLayout(context)
    for (enable in listOf(false,true)) row.addView(Button(context).apply {
      text = when {
        !enable -> "내 목소리"
        !probeOnly -> "변환 목소리"
        converting -> "검사 중"
        else -> "송신 경로 검사"
      }
      isEnabled = !(enable && probeOnly && converting && !failed) // 멈췄을 때는 변환 목소리를 다시 눌러 바로 다시 시작
      isSelected = !failed && enable == (converting && !probeOnly)
      setTextColor(if (isEnabled) -1 else 0xff969fab.toInt())
      backgroundTintList = android.content.res.ColorStateList.valueOf(if (isSelected) 0xff2462d3.toInt() else 0xff33445d.toInt())
      // 내 목소리·변환 목소리를 고르면 동그라미로 접힘
      setOnClickListener { select(epoch,enable); expanded = false; last?.invoke() }
    })
    box.addView(row)
    // 통화 중 마이크를 쓰는 다른 앱이 있으면 눌러서 바꿀 수 있게 (기본은 처음 잡은 앱)
    for (other in others) box.addView(Button(context).apply {
      text = "↔ " + name(other) + " 으로 바꾸기"
      textSize = 12f
      setTextColor(-1)
      backgroundTintList = android.content.res.ColorStateList.valueOf(0xff26354b.toInt())
      setOnClickListener { choose(other) }
    })
    return box
  }

  companion object {
    @Volatile var active: VoicePopup? = null
    /** 기록용: keeper=안 보이는 작은 창 떠 있음(코어 지킴), overlay(이유)=팝업만 */
    @Volatile var mode = "overlay"
  }
}
