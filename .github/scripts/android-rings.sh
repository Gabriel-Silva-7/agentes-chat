#!/usr/bin/env bash
# A call ringing with the app closed (ADR 0298), walked on the emulator from android-screens.sh: the preview app's
# `agentesring://` links stand for the pushes, a picture is taken of each moment, and beside it (rings.txt) what
# Android says it is playing, vibrating and showing then.
set -uo pipefail
out="$1"
pkg="$2"
look="$3"
said="$out/$look-rings.txt"
n=0

link() { adb shell "am start -a android.intent.action.VIEW -d 'agentesring://$1'" > /dev/null; }
# The same with no screen of the app's ever up, as an urgent push finds an app that is closed: let to start something.
closed() {
  adb shell cmd deviceidle tempwhitelist -d 60000 "$pkg" > /dev/null
  adb shell "am start-service -n $pkg/chat.agentes.pushfaces.RingPreviewService -d 'agentesring://$1'" > /dev/null
}
key() { adb shell input keyevent "$1"; }
shot() {
  n=$((n + 1))
  name="$look-rings-$(printf '%02d' "$n")-$1"
  adb exec-out screencap -p > "$out/$name.png"
  {
    echo "== $name"
    adb shell dumpsys notification --noredact | grep -E "m(Sound|Vibrate)NotificationKey|^ *NotificationRecord\(.*pkg=$pkg|mFullScreenIntent" | cut -c1-200
    adb shell dumpsys audio | grep -m1 -E "^- (requested mode|mode) *=|mMode *="
    adb shell dumpsys activity activities | grep -E "topResumedActivity|mResumedActivity" | head -1
    adb shell dumpsys window | grep -E "mShowingDream|mDreamingLockscreen|isKeyguardShowing|mKeyguardShowing|KeyguardShowing" | head -2
  } >> "$said"
}
tap() {
  adb shell uiautomator dump /sdcard/w.xml > /dev/null 2>&1
  at=$(adb exec-out cat /sdcard/w.xml | tr '>' '\n' | grep -iE "(text|content-desc)=\"$1\"" | head -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/')
  set -- "$1" $at
  if [ $# -lt 5 ]; then echo "no \"$1\" to press" >> "$said"; return 1; fi
  adb shell input tap $((($2 + $4) / 2)) $((($3 + $5) / 2))
}
lock() {
  sleep 2
  adb shell input keyevent 223
}
unlock() {
  key 224
  adb shell wm dismiss-keyguard
  sleep 1
  adb shell input text 1234
  key 66
  sleep 2
}

adb root > /dev/null 2>&1
adb wait-for-device
adb logcat -b all -c
adb shell am force-stop "$pkg"
adb shell cmd audio set-ringer-mode NORMAL > /dev/null 2>&1 || true
# The look before this one left it withheld.
adb shell appops set --uid "$pkg" USE_FULL_SCREEN_INTENT allow > /dev/null 2>&1 || true

# In use, the app closed: a banner that rings, a volume key, then answered elsewhere.
link 'start?after=6&name=Ana%20Lima'
sleep 3
key 3
sleep 6
shot banner
key 25
sleep 3
shot silenced
adb shell cmd statusbar expand-notifications
sleep 2
shot silenced-shade
adb shell cmd statusbar collapse
link 'over?after=1'
sleep 3
shot over

# A phone call answered meanwhile silences it.
adb shell am force-stop "$pkg"
closed 'start?after=2&name=Ana%20Lima'
sleep 6
shot before-phone-call
adb emu gsm call 5550100 > /dev/null
sleep 3
key 5
sleep 8
shot phone-call
adb shell dumpsys activity processes "$pkg" | grep -oE "hasShownUi=[a-z]+|isFrozen=[a-z]+|adjType=[a-z-]+" >> "$said"
key 6
sleep 4
key 3
sleep 2
link 'over?after=1'
sleep 3

# Two at once: the second one sounds once the first is over.
link 'start?after=1&name=Ana%20Lima'
sleep 3
link 'start?after=1&name=Ada&kind=agent'
sleep 3
adb shell cmd statusbar expand-notifications
sleep 2
shot two
tap Decline
sleep 2
shot one-left
adb shell cmd statusbar collapse
link 'over?after=1'
sleep 3
adb shell am force-stop "$pkg"

# Locked with a PIN, the app closed: in full over the lock screen, a volume key, then missed.
adb shell settings put secure lock_screen_lock_after_timeout 0
adb shell locksettings set-pin 1234 > /dev/null
link 'start?after=6&name=Ana%20Lima'
lock
sleep 8
shot locked
key 25
sleep 2
shot locked-silenced
link 'miss?after=1'
sleep 4
shot locked-missed
unlock
adb shell am force-stop "$pkg"

# Answered there: no server to join, so the call says so and the lock screen comes back by itself.
link 'start?after=6&name=Maximiliana%20Fernandes%20de%20Albuquerque%20Cavalcanti'
lock
sleep 8
shot locked-long-name
tap Answer
for i in 1 2 3 4 5 6; do
  sleep 1.5
  shot "answered-$i"
done
sleep 6
shot answered-gone
unlock

# The same with the app open behind the lock, which must not come up, nor hear that it is in front.
adb shell monkey -p "$pkg" -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1
sleep 12
link 'start?after=6&name=Ada&kind=agent'
sleep 1
lock
sleep 8
shot locked-agent
tap Answer
sleep 2.5
shot answered-app-behind
key 4
sleep 2
shot answered-back
sleep 5
unlock
shot unlocking
# The app behind is there as it was left.
sleep 6
shot unlocked

# Declined there.
adb shell am force-stop "$pkg"
link 'start?after=6&name=Ana%20Lima'
lock
sleep 8
tap Decline
sleep 2
shot declined
unlock

# Full screen withheld: a banner, over the lock screen a line.
adb shell appops set --uid "$pkg" USE_FULL_SCREEN_INTENT deny
link 'start?after=6&name=Ana%20Lima'
sleep 3
key 3
sleep 6
shot withheld
link 'over?after=1'
sleep 3
link 'start?after=6&name=Ana%20Lima'
lock
sleep 8
key 224
sleep 1
shot withheld-locked
unlock
adb shell am force-stop "$pkg"
adb shell locksettings clear --old 1234 > /dev/null
# Left withheld: Notifications then has its row for it (`preview/kit?page=me&v=notices`).
adb logcat -d -v time '*:W' ReactNativeJS:V > "$out/$look-rings-log.txt" 2>&1 || true
adb logcat -b crash -d > "$out/$look-rings-crash.txt" 2>&1 || true
exit 0
