#!/bin/bash
# 在容器内完成：启动模拟器 → 等开机 → 打开手机原型 → 连续截屏
# 输出全部写到 /out（宿主挂载目录），避免依赖 docker exec / adb 交互
set -u
OUT=/out
mkdir -p "$OUT" /data/tmp
export TMPDIR=/data/tmp
A=/sdk/platform-tools/adb
URL="http://10.0.2.2:4320/"

log() { echo "[$(date +%H:%M:%S)] $*" >> "$OUT/run.log"; }

AVD_NAME="${AVD_NAME:-wbphone}"
MEM="${MEM:-2048}"
CORES="${CORES:-2}"
GPU="${GPU:-off}"
SKIN="${SKIN:-}"

log "启动模拟器 $AVD_NAME mem=${MEM} cores=${CORES} gpu=${GPU} skin=${SKIN:-默认}"
rm -rf /avd/$AVD_NAME.avd/*.lock 2>/dev/null
EXTRA=""
[ -n "$SKIN" ] && EXTRA="-skin $SKIN"
/sdk/emulator/emulator -avd "$AVD_NAME" -no-window -gpu "$GPU" \
  -no-snapshot -no-audio -no-boot-anim -cores "$CORES" -memory "$MEM" \
  -no-metrics -no-snapshot-load -no-snapshot-save $EXTRA \
  > "$OUT/emulator.log" 2>&1 &
EMU_PID=$!
log "emulator pid=$EMU_PID"

$A start-server > /dev/null 2>&1

booted=0
for i in $(seq 1 120); do
  if ! kill -0 $EMU_PID 2>/dev/null; then
    log "模拟器进程退出（$i 次探测）"
    break
  fi
  s=$($A -s emulator-5554 shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')
  if [ "$s" = "1" ]; then booted=1; log "开机完成，用时约 $((i*3))s"; break; fi
  sleep 3
done
echo "$booted" > "$OUT/booted.txt"

if [ "$booted" != "1" ]; then
  $A devices > "$OUT/devices.txt" 2>&1
  log "开机失败，收集状态后退出"
  sleep infinity
fi

$A -s emulator-5554 shell input keyevent 82 > /dev/null 2>&1
$A -s emulator-5554 shell settings put global window_animation_scale 0 2>/dev/null
$A -s emulator-5554 shell settings put global transition_animation_scale 0 2>/dev/null
$A -s emulator-5554 shell svc power stayon true 2>/dev/null
$A -s emulator-5554 shell pm list packages > "$OUT/packages.txt" 2>&1
log "已导出应用列表"

# 打开手机原型
$A -s emulator-5554 shell am start -a android.intent.action.VIEW -d "$URL" > "$OUT/open.txt" 2>&1
log "已尝试打开 $URL"

# 连续截屏，便于观察状态
for n in 1 2 3 4 5 6; do
  sleep 6
  $A -s emulator-5554 exec-out screencap -p > "$OUT/shot$n.png" 2>/dev/null
  log "截图 shot$n"
done

log "进入常驻"
sleep infinity
