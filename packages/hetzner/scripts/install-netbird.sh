#!/bin/sh
# netbird-host.ts sends this file over SSH after ingress or agent join.
# mise-tasks/seed embeds the same script in cloud-init for SEED_NETBIRD=1.
# Stage the binary and a root-only enrolment command without starting a VPN.
# An operator supplies a one-use key over stdin after installation.
set -eu
# The version updater moves these with the server's pin. The digests are what
# GitHub reports for the release's assets.
version=0.85.2
case $(uname -m) in
  x86_64) arch=amd64; digest=1bc4c4c2349919c64a3686df5c92ce4dd562a1d612d43d2af55035c656d0bf00 ;;
  aarch64) arch=arm64; digest=121dc48ff07169745eba05af2466d2fdb554266d347ea5a7fcfd72a9175968b9 ;;
  *) echo "Unsupported NetBird architecture" >&2; exit 1 ;;
esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
curl -fsSL --retry 2 --max-time 90 -o client.tgz \
  "https://github.com/netbirdio/netbird/releases/download/v$version/netbird_${version}_linux_${arch}.tar.gz"
echo "$digest  client.tgz" | sha256sum -c -
tar xzf client.tgz netbird
install -m 755 netbird /usr/local/bin/netbird
cat > enrol <<'ENROL'
#!/bin/sh
# Accept the one-off key only over stdin. Never put it in cloud-init or argv.
set -eu
nb=/usr/local/bin/netbird
umask 077
key=$(mktemp /run/netbird-key.XXXXXX)
trap 'rm -f "$key"' EXIT
cat > "$key"
test -s "$key"
# Refuse to take over another profile or conceal an existing route.
if ip link show wt0 >/dev/null 2>&1; then exit 1; fi
covering=$(ip -4 route show table all match 10.91.0.0/16)
inside=$(ip -4 route show table all root 10.91.0.0/16)
test -z "$inside"
if printf "%s\n" "$covering" | grep -qvE "^(default |local default dev lo table 2004 |$)"; then exit 1; fi
if ! systemctl cat netbird.service >/dev/null 2>&1; then
  # It also writes the drop-in that keeps networkd off NetBird's rules, which
  # networkd reads as its own user.
  (umask 022 && "$nb" service install </dev/null)
fi
systemctl enable --now netbird.service </dev/null
# Keep ICE off the pod and node addresses, and off the Tailscale interface lady
# keeps for recovery SSH. Hysteria redirects 50000-59999, which includes
# WireGuard's usual 51820.
timeout 90 "$nb" up --management-url https://bird.blit.cc --setup-key-file "$key" \
  --wireguard-port 41820 --extra-iface-blacklist tailscale,cilium,lxc,jnet \
  --hostname "$1" --disable-dns --disable-client-routes=false --disable-server-routes=false \
  --disable-ipv6 --allow-server-ssh=false --enable-pq-mlkem
for attempt in $(seq 1 15); do
  if ip -4 -o addr show dev wt0 | grep -q ' inet 10\.91\.'; then exit 0; fi
  sleep 1
done
exit 1
ENROL
install -D -m 700 enrol /usr/local/sbin/jaritanet-netbird
