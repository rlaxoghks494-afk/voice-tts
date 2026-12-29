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
  private val windowParams = WindowManager.LayoutParams(-2,-2,WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
    PixelFormat.TRANSLUCENT).apply {
      gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
      // 옮긴 자리를 기억해서 다음에도 그 자리에 띄웁니다
      x = place.getInt("x",0); y = place.getInt("y",dp(64))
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
  fun end() { hide(); shownFor = null; userClosed = false; refit = false }

  // ---- 작은 창(VoiceWindow): 팝업과 같은 모양. 떠 있는 동안 안드로이드가 빠른 코어를 줌 ----
  private val main = Handler(Looper.getMainLooper())
  /** 폰이 작은 창을 안 띄워 주면 false (이번 실행 동안은 예전 팝업만) */
  private var windowOk = true
  /** 통화 중 사용자가 작은 창을 닫으면 이번 통화는 예전 팝업으로 */
  private var userClosed = false
  private var opening = false
  private var windowExpanded: Boolean? = null
  private var closing: VoiceWindow? = null
  private var refit = false

  private fun launchWindow() {
    if (!windowOk || userClosed || opening) return
    opening = true
    windowExpanded = expanded
    runCatching {
      val screen = window.currentWindowMetrics.bounds
      // 크기는 예전 팝업과 똑같이: 접으면 30dp 동그라미, 펼치면 팝업이 화면에서 잡는 폭과 높이.
      // 삼성이 작은 창 위에 붙이는 손잡이 줄 높이(처음 띄울 때 재서 기억)만큼 세로를 더해서 내용이 안 잘리게
      val (w, body) = if (!expanded) dp(30) to dp(30) else content(context, false).run {
        measure(View.MeasureSpec.makeMeasureSpec(screen.width(), View.MeasureSpec.AT_MOST), View.MeasureSpec.UNSPECIFIED)
        measuredWidth to measuredHeight
      }
      val h = body + place.getInt("cap", 0)
      // 위치도 예전 팝업처럼: 가운데 기준 x, 위쪽 y. 옮긴 자리를 기억하고, 화면 밖으로 나가면 안쪽으로
      val left = ((screen.width() - w) / 2 + windowParams.x).coerceIn(0, (screen.width() - w).coerceAtLeast(0))
      val top = windowParams.y.coerceIn(0, (screen.height() - h).coerceAtLeast(0))
      val opts = ActivityOptions.makeBasic().setLaunchBounds(Rect(left, top, left + w, top + h))
      context.startActivity(Intent(context, VoiceWindow::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION), opts.toBundle())
    }.onFailure { opening = false; windowRefused() }
    // 3초 안에 안 뜨면 예전 팝업으로
    main.postDelayed({ if (opening) { opening = false; windowRefused() } }, 3000)
  }

  /** 작은 창이 떴음: 팝업 내용을 창에 그리고 예전 팝업은 숨김 */
  internal fun attachWindow(win: VoiceWindow) {
    opening = false
    if (shownFor == null) { closing = win; win.finish(); return }
    setWindowContent(win)
    overlayHide()
    mode = "window"
  }

  /** 작은 창 안에 팝업 모양을 그림: 손잡이 줄 아래에, 접으면 정확히 30dp 동그라미 */
  private fun setWindowContent(win: VoiceWindow) {
    val body = content(win, false)
    val box = FrameLayout(win)
    box.addView(body, FrameLayout.LayoutParams(if (expanded) -2 else dp(30), if (expanded) -2 else dp(30), Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL))
    box.setOnApplyWindowInsetsListener { v, insets ->
      val cap = runCatching { insets.getInsets(WindowInsets.Type.captionBar()).top }.getOrDefault(0)
      v.setPadding(0, cap, 0, 0)
      // 손잡이 줄 높이를 처음 알게 됐거나 바뀌었으면 기억하고, 그 높이를 넣어서 다시 띄움 (내용이 잘리지 않게)
      if (cap != place.getInt("cap", 0) && !refit) {
        refit = true // 한 통화에 한 번만 (계속 다시 띄우지 않게)
        place.edit().putInt("cap", cap).apply()
        main.post { if (VoiceWindow.current === win) { closeWindow(); last?.invoke() } }
      }
      insets
    }
    win.setContentView(box)
  }

  /** 사용자가 작은 창을 옮긴 자리를 기억 (예전 팝업과 같은 기준: 가운데 x, 위쪽 y) */
  private fun rememberPlace(win: VoiceWindow) = runCatching {
    val b = win.windowManager.currentWindowMetrics.bounds
    val screen = window.currentWindowMetrics.bounds
    if (b.width() >= screen.width()) return@runCatching // 전체 화면이면 무시
    windowParams.x = b.centerX() - screen.width() / 2
    windowParams.y = b.top
    place.edit().putInt("x", windowParams.x).putInt("y", windowParams.y).apply()
  }

  /** 전체 화면으로 떴거나 못 띄움: 예전 팝업 그대로 */
  internal fun windowRefused() {
    windowOk = false; opening = false; mode = "overlay(refused)"
    if (shownFor != null && view == null) last?.invoke()
  }

  internal fun windowClosed(win: VoiceWindow) {
    if (closing === win) { closing = null; return }
    rememberPlace(win)
    // 사용자가 닫음 (또는 폰이 닫음): 이번 통화는 예전 팝업
    if (shownFor != null) { userClosed = true; mode = "overlay(closed)"; last?.invoke() }
  }

  private fun closeWindow() {
    VoiceWindow.current?.let { rememberPlace(it); closing = it; it.finish() }
    windowExpanded = null
  }

  /** 끌면 옮기고, 거의 안 움직이고 떼면 누른 것으로 봄 */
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
            val range = ((bounds.width() - box.width) / 2).coerceAtLeast(0)
            windowParams.x = (e.rawX.toInt()+dx).coerceIn(-range,range)
            windowParams.y = (e.rawY.toInt()+dy).coerceIn(0,(bounds.height()-box.height).coerceAtLeast(0))
            // 지금 크기(접힌 동그라미는 작게 고정)는 그대로 두고 위치만 옮김
            val lp = WindowManager.LayoutParams().apply { copyFrom(box.layoutParams as WindowManager.LayoutParams); x = windowParams.x; y = windowParams.y }
            runCatching { window.updateViewLayout(box,lp) }
          }
        }
        MotionEvent.ACTION_UP -> if (!moved) onTap() else place.edit().putInt("x",windowParams.x).putInt("y",windowParams.y).apply()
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
    val win = VoiceWindow.current
    if (windowOk && !userClosed && win != null && closing !== win) {
      if (windowExpanded == expanded) { setWindowContent(win); overlayHide(); mode = "window"; return }
      closeWindow() // 접기·펼치기로 크기가 바뀌면 그 크기로 다시 띄움
    }
    overlayHide()
    val v = content(context, true)
    window.addView(v, if (expanded) windowParams else WindowManager.LayoutParams().apply { copyFrom(windowParams); width = dp(30); height = dp(30) })
    view = v
    if (mode == "window") mode = "overlay"
    launchWindow() // 작은 창이 뜨면 팝업은 숨김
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
    /** 기록용: window=작은 창, overlay=예전 팝업 */
    @Volatile var mode = "overlay"
  }
}
