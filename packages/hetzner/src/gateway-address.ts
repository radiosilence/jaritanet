import { remotePreamble } from "@jaritanet/remote";
import * as command from "@pulumi/command";
import type * as hcloud from "@pulumi/hcloud";
import type { SshConnection } from "./vps.ts";

// Replace adds a second /32 when the address changes. Remove only addresses
// in the node range on this interface, after the new address is in place.
export function configureGatewayAddress(address: string) {
  return `set -eu
if ip link show dev jnet0 >/dev/null 2>&1; then
  ip -d link show type dummy | grep -q ': jnet0:' || {
    echo "jnet0 exists and is not a dummy interface" >&2
    exit 1
  }
else
  ip link add jnet0 type dummy
fi
ip link set jnet0 up
ip address replace ${address}/32 dev jnet0
ip -4 -o address show dev jnet0 | awk '$4 ~ /^10[.]99[.]0[.][0-9]+\\/32$/ {print $4}' |
while read -r host; do
  if [ "$host" != "${address}/32" ]; then ip address del "$host" dev jnet0; fi
done`;
}

// The interface must survive a reboot with no mesh daemon or remote peers.
// k3s reads its node address at startup and keeps it for the life of the process.
export function createGatewayAddress(
  connection: SshConnection,
  server: hcloud.Server,
  address: string,
) {
  return new command.remote.Command(
    "gateway-node-address",
    {
      connection,
      create: `${remotePreamble}
cat >/usr/local/sbin/jaritanet-address <<'SCRIPT'
${configureGatewayAddress(address)}
SCRIPT
cat >/etc/systemd/system/jaritanet-address.service <<'UNIT'
[Unit]
Description=Kubernetes gateway address
Before=k3s.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh /usr/local/sbin/jaritanet-address

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable jaritanet-address.service
systemctl restart jaritanet-address.service`,
      triggers: [address],
    },
    { dependsOn: [server], replaceWith: [server] },
  );
}
