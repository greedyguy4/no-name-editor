#!/usr/bin/env bash
# Run the test page in the Android System WebView of a running emulator or device (used by the CI workflow).
set -u
node tools/gputest/serve.mjs --timeout 600 & SERVER=$!
sleep 8
adb reverse tcp:8765 tcp:8765
adb logcat -c
adb shell pm list packages | grep -i -E 'webview|browser|chrome' || true
adb shell dumpsys webviewupdate | grep -i 'current webview' || true
adb shell am start -n org.chromium.webview_shell/.WebViewBrowserActivity -a android.intent.action.VIEW -d http://localhost:8765/
wait $SERVER
STATUS=$?
if [ $STATUS -ne 0 ]; then adb logcat -d | grep -i -E 'chromium|webview|gles|fatal' | tail -60; fi
exit $STATUS
