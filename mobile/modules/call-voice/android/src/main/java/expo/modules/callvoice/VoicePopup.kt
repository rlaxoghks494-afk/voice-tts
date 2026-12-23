package expo.modules.callvoice

import android.content.Context
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.view.*
import android.widget.*

internal class VoicePopup(private val context: Context, val select: (Int,Boolean) -> Unit) {
  private val window = context.getSystemService(WindowManager::class.java)
  private fun dp(n: Int) = (n * context.resources.displayMetrics.density).toInt()
  private val windowParams = WindowManager.LayoutParams(-2,-2,WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
    PixelFormat.TRANSLUCENT).apply { gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL; y = dp(64) }
  private var view: View? = null

  fun hide() { view?.let { window.removeViewImmediate(it) }; view = null }

  fun show(pkg: String, epoch: Int, converting: Boolean, failed: Boolean, label: String) {
    hide()
    val title = if (pkg == PHONE) "기본 전화" else runCatching {
      context.packageManager.run { getApplicationLabel(getApplicationInfo(pkg,0)).toString() }
    }.getOrDefault(pkg)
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
      var dx = 0
      var dy = 0
      setOnTouchListener { _, e ->
        when(e.actionMasked) {
          MotionEvent.ACTION_DOWN -> { dx = windowParams.x - e.rawX.toInt(); dy = windowParams.y - e.rawY.toInt() }
          MotionEvent.ACTION_MOVE -> {
            val bounds = window.currentWindowMetrics.bounds
            val range = ((bounds.width() - box.width) / 2).coerceAtLeast(0)
            windowParams.x = (e.rawX.toInt()+dx).coerceIn(-range,range)
            windowParams.y = (e.rawY.toInt()+dy).coerceIn(0,(bounds.height()-box.height).coerceAtLeast(0))
            runCatching { window.updateViewLayout(box,windowParams) }
          }
        }
        true
      }
    }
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
      isEnabled = !(enable && (failed || (probeOnly && converting)))
      isSelected = !failed && enable == (converting && !probeOnly)
      setTextColor(if (isEnabled) -1 else 0xff969fab.toInt())
      backgroundTintList = android.content.res.ColorStateList.valueOf(if (isSelected) 0xff2462d3.toInt() else 0xff33445d.toInt())
      setOnClickListener { select(epoch,enable) }
    })
    box.addView(row)
    window.addView(box,windowParams)
    view = box
  }
}
