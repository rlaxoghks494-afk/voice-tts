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
sleep 25
adb exec-out screencap -p > $OUT/screen.png || true
adb logcat -d -v threadtime > $OUT/logcat-full.txt
if adb shell pidof "$PKG" >/dev/null; then STATUS="alive"; else STATUS="crashed"; fi
{
  echo "status: $STATUS  commit: ${GITHUB_SHA:-?}"
  echo "===== crash / JS ====="
  grep -E "AndroidRuntime|ReactNativeJS|ReactNative|FATAL|DEBUG  |libc  |Exception|Error|onnx|audioapi|$PKG" $OUT/logcat-full.txt | tail -400
} > $OUT/smoke-log.txt
cat $OUT/smoke-log.txt | head -150
if [ -n "${GH_TOKEN:-}" ]; then
  gh release view ci-logs --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1 || \
    gh release create ci-logs --repo "$GITHUB_REPOSITORY" --prerelease --title "CI 기록" --notes "자동 테스트 기록"
  gh release upload ci-logs $OUT/smoke-log.txt $OUT/screen.png --clobber --repo "$GITHUB_REPOSITORY" || true
fi
[ "$STATUS" = alive ]
