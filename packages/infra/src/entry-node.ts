import {
  createAdminSshAccess,
  createAppArmorStackingWorkaround,
  createAutomaticPatching,
  createExistingBox,
  createHostFirewall,
  createJournalLimit,
  createK3sAgent,
  createKeyOnlySsh,
  createNetworkHardening,
  createNetworkTuning,
  createUdpPortHop,
  POD_CIDR,
  SERVICE_CIDR,
  type K3sConfSchema,
} from "@jaritanet/hetzner";
import { createHostCommand } from "@jaritanet/remote";
import { stageNetbird } from "./netbird-host.ts";
import type * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import type * as tls from "@pulumi/tls";
import type * as z from "zod";
import type { EntryNodeConfSchema } from "./schemas.ts";

/**
 * A VPN entry on a box at another provider, set up over SSH and joined to the
 * cluster as a k3s agent.
 *
 * The native mesh client must be staged before the agent can register.
 */
export function createEntryNode(
  node: z.infer<typeof EntryNodeConfSchema>,
  opts: {
    adminSshKey: string | undefined;
    dependsOn: pulumi.Resource[];
    gatewaySshKey: tls.PrivateKey;
    hysteria: { ports: number[]; hop?: { from: number; to: number } };
    join: { token: pulumi.Input<string>; url: pulumi.Input<string> };
    k3s: z.infer<typeof K3sConfSchema>;
    reservedTaint: string;
  },
) {
  const { name } = node;

  const { connection, server } = createExistingBox(
    name,
    node.host,
    node.hostKey,
    opts.gatewaySshKey.privateKeyOpenssh,
    node.installed,
    opts.dependsOn,
  );
  const firewall = createHostFirewall(name, connection, server, {
    tcp: [
      ...(node.site ? [80] : []),
      443,
      ...node.reality.altPorts,
      ...(node.reality.xhttpRealityPort ? [node.reality.xhttpRealityPort] : []),
    ],
    udp: opts.hysteria.ports,
    cluster: { trusted: [POD_CIDR, SERVICE_CIDR] },
  });

  createNetworkTuning(name, connection, server);
  createNetworkHardening(name, connection, server);
  // Ubuntu's kernel only; it skips itself where the sysctl does not exist.
  createAppArmorStackingWorkaround(name, connection, server);
  createJournalLimit(name, connection, server);
  // The firewall needs no opening for the range: it sees the redirected port.
  createUdpPortHop(
    name,
    connection,
    server,
    opts.hysteria.hop && {
      ...opts.hysteria.hop,
      port: opts.hysteria.ports[0],
    },
  );
  // No Ubuntu Pro: the box may be Debian, and a seat is not worth spending on
  // a machine this stack does not own.
  createAutomaticPatching(name, connection, server);
  const adminSsh = opts.adminSshKey
    ? [createAdminSshAccess(name, connection, server, opts.adminSshKey)]
    : [];
  createKeyOnlySsh(name, connection, server, adminSsh);

  // A box that was an edge before it was a node still runs the edge's systemd
  // transports, which hold :443 and the hy2 ports the DaemonSets need. Stopped
  // and disabled before the node joins, so the pods never meet them; on a box
  // that never was an edge there is nothing to stop.
  const retire = createHostCommand(
    `${name}-retire-systemd-transports`,
    {
      connection,
      create: `set -euo pipefail
units="xray.service hysteria-server.service $(systemctl list-units --all --plain --no-legend 'hysteria-server@*' | awk '{print $1}')"
for unit in $units; do
  systemctl disable --now "$unit" 2>/dev/null || true
done
for unit in $units; do
  if systemctl is-active --quiet "$unit"; then
    echo "$unit is still running" >&2
    exit 1
  fi
done`,
      triggers: ["retire-v1"],
    },
    { dependsOn: [server], replaceWith: [server] },
  );

  const mesh = stageNetbird(name, connection, server, firewall, true);
  // In state, so a rebuilt box rejoins as this node; see createK3sAgent.
  const nodePassword = new random.RandomPassword(`${name}-k3s-node-password`, {
    length: 32,
    special: false,
  });

  const agent = createK3sAgent(
    name,
    connection,
    server,
    opts.k3s,
    { ...opts.join, nodePassword: nodePassword.result },
    [`${opts.reservedTaint}=true:NoSchedule`],
    [mesh, retire, firewall],
  );

  return { agent, name, server, connection };
}
