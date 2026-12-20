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
import { createTailscaleSystemd } from "@jaritanet/vpn";
import * as command from "@pulumi/command";
import type * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import type * as tls from "@pulumi/tls";
import type * as z from "zod";
import type { EntryNodeConfSchema } from "./schemas.ts";

/**
 * A VPN entry on a box at another provider, set up over SSH and joined to the
 * cluster as a k3s agent.
 *
 * Everything that serves the VPN on it is the cluster's: the transports, the
 * DNS cache and the exit are the same DaemonSets the gateway runs, scheduled
 * here by the entry and exit labels main applies once the node exists. What
 * this does is make the box a node: key-only SSH and a host firewall, since no
 * cloud firewall stands in front of it; the same tuning, patching and journal
 * cap as the gateway; tailscaled, whose address is the node's address; and the
 * agent, joined with the taint that reserves the node for the VPN.
 *
 * The host firewall opens what the transports listen on, and trusts the pod and
 * service ranges and the tailnet, which is where every other node, the control
 * plane's kubelet traffic and the exits' clients arrive from. The exit's port
 * is open only there, as on the gateway, where the cloud firewall closes it.
 *
 * tailscaled is told to leave the host's resolver alone. On a box without
 * systemd-resolved it would otherwise take over /etc/resolv.conf, and every
 * lookup on the box would go through MagicDNS for nothing: the cluster and the
 * exits address nodes by IP.
 *
 * Rebuilding the box is a reinstall at the provider, the gateway's key put back,
 * and a new `installed`: every step then runs again, and the agent rejoins as
 * the same node with the node password held here. Its tailnet address changes,
 * which the exit list pins by hand.
 *
 * Returns the agent, which the node's labels must wait for.
 */
export function createEntryNode(
  node: z.infer<typeof EntryNodeConfSchema>,
  opts: {
    adminSshKey: string | undefined;
    authKey: pulumi.Output<string>;
    dependsOn: pulumi.Resource[];
    gatewaySshKey: tls.PrivateKey;
    hysteria: { ports: number[]; hop?: { from: number; to: number } };
    join: { token: pulumi.Input<string>; url: pulumi.Input<string> };
    k3s: z.infer<typeof K3sConfSchema>;
    reservedTaint: string;
    tailnetApi?: {
      clientId: pulumi.Input<string>;
      clientSecret: pulumi.Input<string>;
    };
    tailnetTag: string;
  },
) {
  const { name } = node;

  const { connection, server } = createExistingBox(
    name,
    node.host,
    opts.gatewaySshKey.privateKeyOpenssh,
    node.installed,
    opts.dependsOn,
  );
  createKeyOnlySsh(name, connection, server);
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
  if (opts.hysteria.hop) {
    createUdpPortHop(name, connection, server, {
      ...opts.hysteria.hop,
      port: opts.hysteria.ports[0],
    });
  }
  // No Ubuntu Pro: the box may be Debian, and a seat is not worth spending on
  // a machine this stack does not own.
  createAutomaticPatching(name, connection, server);
  if (opts.adminSshKey) {
    createAdminSshAccess(name, connection, server, opts.adminSshKey);
  }

  // A box that was an edge before it was a node still runs the edge's systemd
  // transports, which hold :443 and the hy2 ports the DaemonSets need. Stopped
  // and disabled before the node joins, so the pods never meet them; on a box
  // that never was an edge there is nothing to stop.
  const retire = new command.remote.Command(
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

  const tailscale = createTailscaleSystemd(
    connection,
    { acceptDns: false, hostname: `jaritanet-${name}`, tag: opts.tailnetTag },
    opts.authKey,
    { name, dependsOn: [server], replaceWith: [server] },
    opts.tailnetApi,
  );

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
    [tailscale, retire, firewall],
  );

  return { agent, name, server, connection };
}
