#!/usr/bin/env bash
# 앱을 설치해 켜고 25초 기다린 뒤 화면과 오류 기록을 저장합니다.
# 기록은 Releases의 "ci-logs"에 올립니다 (Actions 저장 공간을 쓰지 않도록).
set -u
APK="$1"
PKG=com.voicetts.app
OUT=/tmp/smoke; mkdir -p $OUT
adb install -r "$APK"
adb shell pm grant $PKG android.permission.RECORD_AUDIO || true
adb logcat -c
adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1
# 자체 테스트(모델 열기 + 변환)가 끝나거나 앱이 꺼질 때까지 최대 5분 기다립니다 (큰 모델은 3분이 빠듯했음).
for i in $(seq 1 60); do
  sleep 5
  if adb logcat -d | grep -qE "SELFTEST (OK|FAIL)"; then break; fi
  if ! adb shell pidof "$PKG" >/dev/null; then sleep 3; break; fi
done
adb exec-out screencap -p > $OUT/screen.png || true
# 모델 줄 화면: 모델 1개, 8개일 때 (자체 테스트가 끝난 뒤 만듦)
N0="${SMOKE_NAME:-smoke}"
# 화면 전체(위에서 아래로): 밝은 화면은 SHOT8 뒤, 어두운 화면은 SHOTD 뒤에 밀어 올리며 찍음
pages() {
  for p in 1 2 3 4 5 6; do
    adb exec-out screencap -p > $OUT/$N0-$1-p$p.png || true
    adb shell input swipe 160 520 160 170 400 || true; sleep 1
  done
  for p in 1 2 3 4 5 6 7; do adb shell input swipe 160 170 160 560 200 || true; done
}
for k in 1 8 D; do
  for i in $(seq 1 30); do adb logcat -d | grep -q "SELFTEST SHOT$k" && break; sleep 1; done
  sleep 1; adb exec-out screencap -p > $OUT/$N0-models$k.png || true
  [ $k = 8 ] && pages light
  [ $k = D ] && pages dark
done
# 통화 팝업 + 코어 지키기 막대 창을 같이 띄워서 팝업이 제대로 보이고 눌리는지 (Shizuku 없이 가능한 만큼, 12-30)
popup_test() {
  adb root >/dev/null 2>&1 || true; sleep 3; adb wait-for-device
  adb shell settings put global enable_freeform_support 1 || true
  adb shell settings put global force_resizable_activities 1 || true
  adb shell appops set $PKG SYSTEM_ALERT_WINDOW allow || true
  adb shell input keyevent KEYCODE_HOME; sleep 2
  adb shell am startservice -n $PKG/expo.modules.callvoice.PopupService -a show --es pkg com.android.settings --ei epoch 1 --es label "테스트" || true
  sleep 2
  adb shell am start -n $PKG/expo.modules.callvoice.VoiceWindow --windowingMode 5 --ez selftest true || true
  sleep 4
  adb exec-out screencap -p > $OUT/$N0-popup1.png || true
  adb shell dumpsys window windows | grep -E "Window #|mFrame=|alpha=|VoiceWindow|PopupService|TYPE_APPLICATION_OVERLAY|ty=APPLICATION_OVERLAY" | head -60 > $OUT/$N0-popup-windows.txt || true
  D=$(adb shell wm density | grep -o "[0-9]*" | tail -1); D=${D:-420}
  # 펼친 팝업의 "내 목소리" 버튼 (왼쪽 위 16dp,64dp 자리에서 아래로 약 80dp) → 누르면 동그라미로 접힘
  X=$(( (16 + 50) * D / 160 )); Y=$(( (64 + 82) * D / 160 ))
  adb shell input tap $X $Y; sleep 2
  adb exec-out screencap -p > $OUT/$N0-popup2.png || true
  # 접힌 동그라미 누르면 다시 펼침
  X=$(( (16 + 15) * D / 160 )); Y=$(( (64 + 15) * D / 160 ))
  adb shell input tap $X $Y; sleep 2
  adb exec-out screencap -p > $OUT/$N0-popup3.png || true
}
popup_test
adb logcat -d -v threadtime > $OUT/logcat-full.txt
if adb shell pidof "$PKG" >/dev/null; then STATUS="alive"; else STATUS="crashed"; fi
if [ "${EXPO_PUBLIC_SELFTEST:-}" = 1 ]; then
  if grep -q "SELFTEST OK" $OUT/logcat-full.txt; then STATUS="$STATUS selftest-ok"; else STATUS="$STATUS selftest-failed"; fi
fi
N="${SMOKE_NAME:-smoke}"

{
  echo "status: $STATUS  commit: ${GITHUB_SHA:-?}"
  echo "===== crash / JS ====="
  grep -E "SELFTEST|AndroidRuntime|ReactNativeJS|ReactNative|FATAL|DEBUG  |libc  |lowmemory|Exception|Error|onnx|audioapi|$PKG" $OUT/logcat-full.txt | tail -500
} > $OUT/$N-log.txt
cp $OUT/screen.png $OUT/$N-screen.png 2>/dev/null || true
head -200 $OUT/$N-log.txt
if [ -n "${GH_TOKEN:-}" ]; then
  gh release view ci-logs --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1 || \
    gh release create ci-logs --repo "$GITHUB_REPOSITORY" --prerelease --title "CI 기록" --notes "자동 테스트 기록"
  gh release upload ci-logs $OUT/$N-log.txt $OUT/$N-screen.png $OUT/$N-models1.png $OUT/$N-models8.png $OUT/$N-modelsD.png $OUT/$N-light-p*.png $OUT/$N-dark-p*.png $OUT/$N-popup1.png $OUT/$N-popup2.png $OUT/$N-popup3.png $OUT/$N-popup-windows.txt --clobber --repo "$GITHUB_REPOSITORY" || true
fi
case "$STATUS" in alive*) ;; *) exit 1;; esac
case "$STATUS" in *selftest-failed) exit 1;; esac
