package t.focus;
import android.app.*; import android.os.*; import android.util.Log; import android.view.*;
/** 통화 중에 쓰는 다른 앱 역할 */
public class Other extends Activity {
  @Override public void onWindowFocusChanged(boolean f) { Log.i("FOCUST", "other focus=" + f); }
  @Override public boolean dispatchTouchEvent(MotionEvent e) { Log.i("FOCUST", "other touch a=" + e.getAction() + " late=" + (SystemClock.uptimeMillis() - e.getEventTime())); return true; }
  @Override public boolean dispatchKeyEvent(KeyEvent e) { Log.i("FOCUST", "other key=" + e.getKeyCode() + " a=" + e.getAction() + " late=" + (SystemClock.uptimeMillis() - e.getEventTime())); return true; }
}
