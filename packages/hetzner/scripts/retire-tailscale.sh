#!/bin/sh
# Gateway only. Never purge state or remove dependencies.
set -eu
if dpkg-query -W -f='${db:Status-Status}' tailscale 2>/dev/null | grep -qx installed; then
  ip -4 addr show dev wt0 | grep -q 'inet 10\.91\.'
  test -z "$(ip -4 route show table 52 2>/dev/null | grep -E '^10\.(42|99)\.' || true)"
  systemctl disable --now tailscaled
  DEBIAN_FRONTEND=noninteractive apt-get remove -y --no-auto-remove tailscale
fi
