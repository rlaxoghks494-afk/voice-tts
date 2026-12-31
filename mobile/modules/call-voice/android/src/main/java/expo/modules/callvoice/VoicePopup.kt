package expo.modules.callvoice

import android.content.Context
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.view.*
import android.widget.*

internal class VoicePopup(private val context: Context, val select: (Int,Boolean) -> Unit, val choose: (String) -> Unit) {
  private val window = context.getSystemService(WindowManager::class.java)
  private fun dp(n: Int) = (n * context.resources.displayMetrics.density).toInt()
  // 보고 만지는 건 예전 팝업 (손잡이 없음, 끌어서 옮기기). 자리는 PopupSpots가 동그라미 왼쪽 위 모서리로 기억 (12-30 하린님)
  private val windowParams = WindowManager.LayoutParams(-2,-2,WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
    PixelFormat.TRANSLUCENT).apply {
      gravity = Gravity.TOP or Gravity.LEFT
      alpha = 0.7f // 뒤 화면이 비쳐 보이게 (투명도 70%)
    }
  private val place get() = context.getSharedPreferences("voice_popup",0)
  private val spots = PopupSpots({ if (place.contains(it)) place.getInt(it, 0) else null },
    { k, v -> place.edit().putInt(k, v).apply() }, dp(16), dp(64))
  private fun screen() = window.currentWindowMetrics.bounds.let { spots.screen(it.width(), it.height()) }
  /** 지금 팝업을 그린 화면 (접은 화면/펼친 화면) */
  private var shownScreen = ""
  /** 손가락을 대고 있는 동안에는 새로 그리지 않고, 그 사이 바뀐 내용은 뗀 뒤에 한 번 그림 */
  private var touching = false
  private var pending = false
  private var view: View? = null
  /** 작은 동그라미(접힘)로 떠 있다가 누르면 펼쳐짐. 다시 보여 줄 때도 상태를 기억 */
  private var expanded = false
  private var last: (() -> Unit)? = null
  /** 지금 팝업을 띄운 통화 앱. 새 통화가 시작되면 접힌 동그라미로 띄웁니다 */
  private var shownFor: String? = null

  /** 통화가 끝나면 닫고, 다음 통화는 접힌 상태로 시작 */
  fun end() { hide(); shownFor = null; spots.closeCard() }

  /** 폴드를 접거나 펴면 그 화면에서 기억한 자리로 */
  fun screenChanged() { if (view != null && screen() != shownScreen) last?.invoke() }

  /** 끌면 옮기고, 거의 안 움직이고 떼면 누른 것으로 봄. 자리는 왼쪽 위 모서리 기준, 화면 밖으로는 안 나감 */
  private fun draggable(v: View, target: () -> View, onTap: () -> Unit) {
    var dx = 0; var dy = 0; var sx = 0f; var sy = 0f; var moved = false
    val card = expanded
    v.setOnTouchListener { _, e ->
      val box = target()
      val lp = box.layoutParams as WindowManager.LayoutParams
      when (e.actionMasked) {
        MotionEvent.ACTION_DOWN -> { touching = true; dx = lp.x - e.rawX.toInt(); dy = lp.y - e.rawY.toInt(); sx = e.rawX; sy = e.rawY; moved = false }
        MotionEvent.ACTION_MOVE -> {
          if (Math.abs(e.rawX - sx) + Math.abs(e.rawY - sy) > dp(8)) moved = true
          if (moved && touching) {
            val bounds = window.currentWindowMetrics.bounds
            lp.x = (e.rawX.toInt()+dx).coerceIn(0,(bounds.width()-box.width).coerceAtLeast(0))
            lp.y = (e.rawY.toInt()+dy).coerceIn(0,(bounds.height()-box.height).coerceAtLeast(0))
            runCatching { window.updateViewLayout(box,lp) }
          }
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> if (touching) {
          touching = false
          val redraw = pending; pending = false
          // 끄는 동안 화면을 접거나 폈으면 그 자리는 저장하지 않음
          if (moved && screen() == shownScreen) spots.moved(shownScreen, card, lp.x, lp.y)
          if (!moved && e.actionMasked == MotionEvent.ACTION_UP) onTap() else if (redraw) last?.invoke()
        }
      }
      true
    }
  }

  private fun name(pkg: String) = if (pkg == PHONE) "기본 전화" else runCatching {
    context.packageManager.run { getApplicationLabel(getApplicationInfo(pkg,0)).toString() }
  }.getOrDefault(pkg)

  private fun overlayHide() { touching = false; pending = false; view?.let { window.removeViewImmediate(it) }; view = null }
  fun hide() { overlayHide() }

  private var pkg = ""; private var epoch = 0; private var converting = false; private var failed = false
  private var label = ""; private var others: List<String> = emptyList()

  fun show(pkg: String, epoch: Int, converting: Boolean, failed: Boolean, label: String, others: List<String> = emptyList()) {
    last = { show(pkg, epoch, converting, failed, label, others) }
    if (touching && view != null) { pending = true; return }
    if (pkg != shownFor) { shownFor = pkg; expanded = false } // 통화 시작: 작은 동그라미로, 누르면 펼쳐짐 (12-31 유인나님)
    this.pkg = pkg; this.epoch = epoch; this.converting = converting; this.failed = failed; this.label = label; this.others = others
    overlayHide()
    val v = content(context, true)
    // 펼친 카드가 화면 밖으로 나가면 안쪽으로 (자리 기억은 그대로)
    val screen = window.currentWindowMetrics.bounds
    v.measure(View.MeasureSpec.makeMeasureSpec(screen.width(), View.MeasureSpec.AT_MOST), View.MeasureSpec.UNSPECIFIED)
    val w = if (expanded) v.measuredWidth else dp(30); val h = if (expanded) v.measuredHeight else dp(30)
    shownScreen = screen()
    val spot = spots.at(shownScreen, expanded)
    val lp = WindowManager.LayoutParams().apply {
      copyFrom(windowParams)
      if (!expanded) { width = dp(30); height = dp(30) }
      x = spot.first.coerceIn(0, (screen.width() - w).coerceAtLeast(0))
      y = spot.second.coerceIn(0, (screen.height() - h).coerceAtLeast(0))
    }
    window.addView(v, lp)
    view = v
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

}
