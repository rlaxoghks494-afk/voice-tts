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
# 자체 테스트(모델 열기 + 변환)가 끝나거나 앱이 꺼질 때까지 최대 3분 기다립니다.
for i in $(seq 1 36); do
  sleep 5
  if adb logcat -d | grep -qE "SELFTEST (OK|FAIL)"; then break; fi
  if ! adb shell pidof "$PKG" >/dev/null; then sleep 3; break; fi
done
adb exec-out screencap -p > $OUT/screen.png || true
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
  gh release upload ci-logs $OUT/$N-log.txt $OUT/$N-screen.png --clobber --repo "$GITHUB_REPOSITORY" || true
fi
case "$STATUS" in alive*) ;; *) exit 1;; esac
case "$STATUS" in *selftest-failed) exit 1;; esac
