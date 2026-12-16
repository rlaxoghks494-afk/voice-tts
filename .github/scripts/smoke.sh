#!/usr/bin/env bash
# 앱을 설치해 켜고 25초 기다린 뒤, 살아 있으면 성공. 죽으면 오류 기록을 출력하고 실패.
set -u
APK="$1"
PKG=com.voicetts.app
adb install -r "$APK"
adb logcat -c
adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1
sleep 25
adb exec-out screencap -p > /tmp/screen.png || true
echo "===== logcat (crash / JS errors) ====="
adb logcat -d -v brief AndroidRuntime:E ReactNativeJS:V ReactNative:V ReactNativeJNI:V DEBUG:V libc:F '*:S' | tail -200
if adb shell pidof "$PKG" >/dev/null; then
  echo "✓ 앱이 25초 뒤에도 실행 중"
  exit 0
fi
echo "✗ 앱이 꺼졌습니다"
adb logcat -d -v brief | grep -i -E "fatal|exception|$PKG|onnx|audioapi" | tail -150
exit 1
