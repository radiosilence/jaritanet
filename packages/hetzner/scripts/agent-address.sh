#!/bin/sh
# Installed on agents only. NetBird owns the address, k3s reads a normal
# config drop-in. Never fall back to a LAN or public IP during boot.
set -eu
install -d -m 755 /etc/systemd/system/k3s-agent.service.d
install -d -m 700 /etc/rancher/k3s/config.yaml.d
cat >/usr/local/sbin/jaritanet-agent-address <<'SCRIPT'
#!/bin/sh
set -eu
addr=$(ip -4 -o addr show dev wt0 scope global | awk '$4 ~ /^10[.]91[.][0-9]+[.][0-9]+\/16$/ {print $4}')
printf '%s\n' "$addr" | awk 'NF != 1 || NR > 1 { exit 1 }'
umask 077
config=/etc/rancher/k3s/config.yaml.d/90-node-ip.yaml
printf 'node-ip: "%s"\n' "${addr%/*}" > "$config.tmp"
mv "$config.tmp" "$config"
SCRIPT
chmod 755 /usr/local/sbin/jaritanet-agent-address
cat >/etc/systemd/system/k3s-agent.service.d/90-address.conf <<'UNIT'
[Unit]
Wants=netbird.service
After=netbird.service
StartLimitIntervalSec=0
[Service]
ExecStartPre=/usr/local/sbin/jaritanet-agent-address
Restart=always
RestartSec=5s
UNIT
if [ -x /usr/local/sbin/jaritanet-recovery-ssh ]; then /usr/local/sbin/jaritanet-recovery-ssh; fi
systemctl daemon-reload
