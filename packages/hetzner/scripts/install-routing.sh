#!/bin/sh
set -eu
# Left to itself NetBird picks nftables or iptables from the tables it finds
# when it starts, so a reboot can change which chain holds its input rules. It
# clears the other backend's table from its own state file. Deleting it here as
# well covers a lost state file, since a leftover table keeps dropping traffic
# on wt0 whatever iptables accepts.
install -d -m 755 /etc/systemd/system/netbird.service.d
cat >/etc/systemd/system/netbird.service.d/90-routing.conf <<'UNIT'
[Service]
Environment=NB_SKIP_NFTABLES_CHECK=true
ExecStartPre=-/usr/sbin/nft delete table ip netbird
ExecStartPre=/usr/local/sbin/jaritanet-mesh-routing
UNIT
systemctl daemon-reload
/usr/local/sbin/jaritanet-mesh-routing

# A running client keeps the backend it started with.
if systemctl is-active --quiet netbird.service && nft list table ip netbird >/dev/null 2>&1; then
  systemctl restart netbird.service
  if ! timeout 60 sh -c 'until ip link show wt0 >/dev/null 2>&1; do sleep 1; done'; then
    echo "NetBird did not bring wt0 back within 60s of a restart" >&2
    exit 1
  fi
fi

# NetBird rebuilds its input chain whenever its engine restarts, which it does
# without the unit restarting, so the exceptions are checked on a timer.
cat >/etc/systemd/system/jaritanet-mesh.service <<'UNIT'
[Unit]
Description=Check Kubernetes listeners on NetBird
After=netbird.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/jaritanet-mesh-routing refresh
UNIT
cat >/etc/systemd/system/jaritanet-mesh.timer <<'UNIT'
[Timer]
OnBootSec=15
OnUnitActiveSec=30
AccuracySec=2
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now jaritanet-mesh.timer
# Through the unit, so this and a run the timer started cannot both insert.
if ! systemctl start jaritanet-mesh.service; then
  journalctl -u jaritanet-mesh.service -n 5 --no-pager >&2
  exit 1
fi
