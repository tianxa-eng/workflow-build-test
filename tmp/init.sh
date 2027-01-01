D=/opt/hermes-runtime/desktop R=/opt/hermes-runtime
CUA_VERSION=0.82.1
CUA_URL=https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.82.1/cua-driver-rs-0.82.1-darwin-universal.tar.gz; CUA_SHA256=586c628a976251254a5373b388fd96b660208191a82d685d36b9245a4ff4a260
A=/Applications/CuaDriver.app; C=$A/Contents/MacOS/cua-driver
missing_permissions() {
  granted=$("$C" permissions status --json 2>/dev/null)
  case "$granted" in *"\"accessibility\": true"*) ;; *) echo "辅助功能: 系统设置 > 隐私与安全性 > 辅助功能, 打开 Cua Driver" ;; esac
  case "$granted" in *"\"screen_recording\": true"*) ;; *) echo "录屏: 系统设置 > 隐私与安全性 > 录屏与系统录音, 打开 Cua Driver" ;; esac
  case "$granted" in *"\"direct_capture_verification\": {"*) ;; *) echo "直接截屏: 上面两个都打开之后, 会弹一个框问这件事, 点允许" ;; esac
}
[ "$(sw_vers -productVersion | cut -d. -f1)" -ge 13 ] || { echo "cua-driver $CUA_VERSION 要 macOS 13 以上, 这台是 $(sw_vers -productVersion)"; exit 3; }
have=$("$C" --version 2>/dev/null | awk '{print $NF}')
if [ "$have" = "$CUA_VERSION" ]; then echo "cua-driver $CUA_VERSION already"
elif [ -e "$A" ] && [ ! -e "$D/installed" ]; then
  echo "这台上已有 $A (版本 ${have:-认不出}), 不是 hermes 装的, 没有动它。hermes 要用 $CUA_VERSION: 先把它移到废纸篓, 再试一次"; exit 3
else
  N="$D/new"; rm -rf "${D:?}/new"; mkdir -p "$N"
  curl -fsSL --retry 3 -o "$D/cua-driver.tar.gz" "$CUA_URL" || { echo "下载不了 $CUA_URL"; exit 3; }
  echo "$CUA_SHA256  $D/cua-driver.tar.gz" | shasum -a 256 -c - || { echo "下载的包与 hermes 钉的 sha256 对不上, 没有装"; exit 3; }
  tar -xzf "$D/cua-driver.tar.gz" -C "$N" --strip-components 1 && codesign --verify --strict "$N/CuaDriver.app" || { echo "包解不开, 或应用的签名不对, 没有装"; exit 3; }
  [ ! -x "$C" ] || "$C" stop
  rm -rf /Applications/CuaDriver.app && cp -R "$N/CuaDriver.app" /Applications/ || { echo "写不进 /Applications: $(id -un) 要是这台的管理员"; exit 3; }
  echo "$CUA_VERSION" > "$D/installed"; rm -rf "${D:?}/new" "$D/cua-driver.tar.gz"; "$C" --version
fi
"$C" telemetry disable
"$C" status >/dev/null 2>&1 || open -n -g -a "$A" --args serve --no-overlay
for i in $(seq 1 40); do "$C" status >/dev/null 2>&1 && break; sleep 0.5; done
"$C" status >/dev/null 2>&1 || { echo "守护进程 20 秒没起来: $(id -un) 在这台的屏幕上登录着吗?"; exit 4; }
echo "cua-driver running"
missing=$(missing_permissions)
[ -n "$missing" ] || { echo ready; exit 0; }
pgrep -f "permissions grant" >/dev/null || { nohup sh -c 'i=0; until "$0" permissions grant || [ $((i += 1)) -ge 10 ]; do sleep 2; done' "$C" >> "$D/grant.log" 2>&1 < /dev/null & }
echo "还差主人在这台的屏幕上点一次 (只有这一次, 引导已经打开, 开着半小时):"; echo "$missing"; exit 9
