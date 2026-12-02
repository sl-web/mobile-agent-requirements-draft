#!/usr/bin/env bash
# 生成本地 CA 与服务器证书，供局域网 HTTPS 使用。
#
# 为什么需要：service worker 只在安全上下文（HTTPS 或 localhost）里能注册。
# 手机通过 http://192.168.x.x 访问时不是安全上下文，「添加到主屏幕」不可用。
# 自签证书还必须被手机真正信任，否则浏览器即使点了「继续访问」也不算安全上下文。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# 证书放在 data/ 之外：重置演示数据时不会把证书删掉，
# 手机上装过的 CA 信任关系可以长期复用。
DIR="${WB_CERT_DIR:-$ROOT/certs}"
mkdir -p "$DIR"

# 收集需要写进 SAN 的地址：本机所有非回环 IPv4 + 手工追加 + localhost
IPS="$(ip -4 addr show 2>/dev/null | grep -oP 'inet \K[\d.]+' | grep -v '^127\.' | sort -u || true)"
if [ -n "${WB_EXTRA_IP:-}" ]; then IPS="$IPS"$'\n'"$WB_EXTRA_IP"; fi

SAN="DNS:localhost,IP:127.0.0.1"
for ip in $IPS; do
  if ! printf '%s' "$SAN" | grep -q "IP:${ip}\(,\|$\)"; then
    SAN="$SAN,IP:${ip}"
  fi
done

# 选一个「像局域网」的地址作 CN：优先 192.168.x，其次 10.x，
# 避免把 docker 网桥（172.17.x）写进证书标题
pick_ip() {
  for ip in $IPS; do case "$ip" in 192.168.*) printf '%s' "$ip"; return;; esac; done
  for ip in $IPS; do case "$ip" in 10.*) printf '%s' "$ip"; return;; esac; done
  printf '%s\n' "$IPS" | head -1
}
FIRST_IP="$(pick_ip)"
[ -z "$FIRST_IP" ] && FIRST_IP="localhost"

# openssl 3.x 读不了 <(进程替换) 生成的 -extfile，必须落成真实文件
EXT="$(mktemp)"
trap 'rm -f "$EXT" "$DIR/server.csr" "$DIR/ca.srl"' EXIT

# CA 只在缺失时生成，之后换 IP 只重签服务器证书，手机上的信任关系不用重做
if [ -f "$DIR/ca.key" ] && [ -f "$DIR/ca.crt" ]; then
  echo "复用已有 CA：$DIR/ca.crt"
else
  openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
    -keyout "$DIR/ca.key" -out "$DIR/ca.crt" \
    -subj "/CN=WorkBuddy Local CA/O=WorkBuddy Dev" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" >/dev/null 2>&1
  echo "已生成 CA：$DIR/ca.crt（有效期 10 年）"
fi
chmod 600 "$DIR/ca.key"

openssl req -newkey rsa:2048 -nodes \
  -keyout "$DIR/server.key" -out "$DIR/server.csr" \
  -subj "/CN=$FIRST_IP" >/dev/null 2>&1

printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=%s\n' "$SAN" > "$EXT"

openssl x509 -req -in "$DIR/server.csr" \
  -CA "$DIR/ca.crt" -CAkey "$DIR/ca.key" -CAcreateserial \
  -out "$DIR/server.crt" -days 825 -sha256 \
  -extfile "$EXT" >/dev/null

if [ ! -s "$DIR/server.crt" ]; then
  echo "签发失败：server.crt 未生成" >&2
  exit 1
fi

chmod 600 "$DIR/server.key"

echo "已签发服务器证书：$DIR/server.crt"
echo "覆盖地址：$SAN"
echo ""
echo "下一步："
echo "  1. 重启服务（npm run serve），日志会打印手机访问地址"
echo "  2. 把 $DIR/ca.crt 传到手机并安装信任"
echo "     Android：设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书"
echo "     iOS：用 Safari 下载 → 设置 → 通用 → VPN与设备管理 安装描述文件"
echo "          → 设置 → 通用 → 关于本机 → 证书信任设置 里打开完全信任"
echo "  3. 手机访问 https://<本机IP>:4443/，菜单里选「添加到主屏幕」"
