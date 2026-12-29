package expo.modules.callvoice

import android.content.Context
import android.graphics.PixelFormat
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
  fun end() { hide(); shownFor = null }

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

  fun hide() { view?.let { window.removeViewImmediate(it) }; view = null }

  fun show(pkg: String, epoch: Int, converting: Boolean, failed: Boolean, label: String, others: List<String> = emptyList()) {
    last = { show(pkg, epoch, converting, failed, label, others) }
    if (pkg != shownFor) { shownFor = pkg; expanded = true } // 통화 시작: 펼쳐서 바로 고를 수 있게
    hide()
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
      draggable(bubble, { bubble }) { expanded = true; last?.invoke() }
      window.addView(bubble, WindowManager.LayoutParams().apply { copyFrom(windowParams); width = dp(30); height = dp(30) })
      view = bubble
      return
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
    draggable(header, { box }) { expanded = false; last?.invoke() }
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
    window.addView(box,windowParams)
    view = box
  }
}
