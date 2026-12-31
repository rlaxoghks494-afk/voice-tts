package t.focus;
import android.app.*; import android.graphics.*; import android.graphics.drawable.*; import android.os.*; import android.util.Log; import android.view.*;
/** VoiceWindow와 같은 설정의 창. alpha와 focusable만 바꿔 비교 */
public class Mini extends Activity {
  @Override protected void onCreate(Bundle b) {
    super.onCreate(b);
    getWindow().setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
    WindowManager.LayoutParams p = getWindow().getAttributes(); p.alpha = getIntent().getFloatExtra("alpha", 0f); getWindow().setAttributes(p);
    getWindow().addFlags(WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL);
    if (getIntent().getBooleanExtra("nofocus", false)) getWindow().addFlags(WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE);
    Log.i("FOCUST", "mini multi=" + isInMultiWindowMode());
  }
  @Override public void onWindowFocusChanged(boolean f) { Log.i("FOCUST", "mini focus=" + f); }
  @Override public boolean dispatchKeyEvent(KeyEvent e) { Log.i("FOCUST", "mini key=" + e.getKeyCode() + " a=" + e.getAction()); return super.dispatchKeyEvent(e); }
  @Override protected void onDestroy() { super.onDestroy(); Log.i("FOCUST", "mini destroyed"); }
}
