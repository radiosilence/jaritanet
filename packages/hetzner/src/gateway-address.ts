import { remotePreamble } from "@jaritanet/remote";
import * as command from "@pulumi/command";
import type * as hcloud from "@pulumi/hcloud";
import type { SshConnection } from "./vps.ts";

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
if ip link show jnet0 >/dev/null 2>&1 && ! ip -d link show type dummy | grep -q ": jnet0:"; then
  echo "jnet0 exists and is not a dummy interface" >&2
  exit 1
fi
cat >/etc/systemd/system/jaritanet-address.service <<'UNIT'
[Unit]
Description=Kubernetes gateway address
Before=k3s.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -ec 'ip link show dev jnet0 >/dev/null 2>&1 || ip link add jnet0 type dummy'
ExecStart=/usr/sbin/ip link set jnet0 up
ExecStart=/usr/sbin/ip address replace ${address}/32 dev jnet0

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
