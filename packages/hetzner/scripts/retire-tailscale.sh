#!/bin/sh
# Runs on every host Pulumi reaches. Never run it on lady, where Tailscale is
# the way in when NetBird is down. Its state directory stays, so reinstalling
# the package brings the same registration back.
set -eu
if dpkg-query -W -f='${db:Status-Status}' tailscale 2>/dev/null | grep -qx installed; then
  if ! ip -4 addr show dev wt0 | grep -q 'inet 10\.91\.'; then
    echo "Tailscale kept: wt0 has no NetBird address" >&2
    exit 1
  fi
  if ip -4 route show table 52 2>/dev/null | grep -E '^10\.(42|99)\.' >&2; then
    echo "Tailscale kept: it still carries the cluster routes above" >&2
    exit 1
  fi
  systemctl disable --now tailscaled
  DEBIAN_FRONTEND=noninteractive apt-get remove -y --no-auto-remove tailscale
fi
# The guard goes after the client whose interface it restricts.
rm -f /usr/local/sbin/jaritanet-recovery-ssh \
  /etc/apt/sources.list.d/tailscale.list \
  /usr/share/keyrings/tailscale-archive-keyring.gpg
nft delete table inet jaritanet_recovery 2>/dev/null || true
