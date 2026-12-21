#!/bin/sh
set -eu
install -d -m 755 /etc/systemd/system/netbird.service.d
cat >/etc/systemd/system/netbird.service.d/90-routing.conf <<'UNIT'
[Service]
ExecStartPre=/usr/local/sbin/jaritanet-mesh-routing
UNIT
systemctl daemon-reload
/usr/local/sbin/jaritanet-mesh-routing

# Peer changes can rebuild the NetBird-owned INPUT chain. Recheck the
# two source-specific rules without recycling the network service.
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
