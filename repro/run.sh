set -u
adb root; sleep 3; adb wait-for-device
adb shell settings put global enable_freeform_support 1; adb shell settings put global force_resizable_activities 1
adb shell settings put secure show_first_crash_dialog 0
adb install -r /tmp/focus.apk
foc() { echo "-- $1"; adb shell dumpsys input | grep -A3 -E '^ *(FocusedApplications|FocusedWindows|FocusRequests)' ; adb shell dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' | sort -u; }
key() { s=$(date +%s%N); adb shell input keyevent $1; echo "keyevent $1 took $(( ($(date +%s%N)-s)/1000000 ))ms"; }
tap() { s=$(date +%s%N); adb shell input tap 160 400; echo "tap took $(( ($(date +%s%N)-s)/1000000 ))ms"; }
one() { # 이름, 옵션
  echo "=================== $1"; shift
  adb shell am force-stop t.focus; adb logcat -c; adb shell input keyevent KEYCODE_HOME; sleep 2
  adb shell am start -W -n t.focus/.Other >/dev/null; sleep 2; tap
  adb shell am start -n t.focus/.Mini --windowingMode 5 "$@" >/dev/null; sleep 3
  foc "떠 있는 직후"; key 4 & sleep 1; tap; tap; wait; sleep 1
  foc "뒤로 가기와 터치 뒤"
  adb shell am start -n t.focus/.Mini --windowingMode 5 "$@" >/dev/null; sleep 3
  key KEYCODE_APP_SWITCH; sleep 3; foc "최근 앱 화면"; key KEYCODE_APP_SWITCH; sleep 3; foc "앱 바꾼 뒤"; key 29; sleep 8
  adb logcat -d -v time | grep -E 'FOCUST|ANR in|no focused|not responding|Waiting because|Dropp|dispatching timed|Input dispatching' | cut -c1-230 | tail -60
}
{ one "A 지금 앱: alpha 0" --ef alpha 0
  one "B alpha 0.01" --ef alpha 0.01
  one "C 포커스 차단" --ef alpha 0.01 --ez nofocus true; } 2>&1 | tee /tmp/result.txt
