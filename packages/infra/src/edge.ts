import {
  createAdminSshAccess,
  createAutomaticPatching,
  createExistingBox,
  createHostFirewall,
  createKeyOnlySsh,
  createMainlineKernel,
  createNetworkHardening,
  createNetworkTuning,
  inboundRule,
} from "@jaritanet/hetzner";
import {
  createHysteriaSystemd,
  createXraySystemd,
  type Hosts,
  type VpnUser,
  XrayConfSchema,
} from "@jaritanet/vpn";
import * as hcloud from "@pulumi/hcloud";
import * as pulumi from "@pulumi/pulumi";
import * as tls from "@pulumi/tls";
import type * as z from "zod";
import type { EdgeConfSchema } from "./schemas.ts";

export function createEdge(
  edge: z.infer<typeof EdgeConfSchema>,
  users: VpnUser[],
  hosts: Hosts,
  adminSshKey: string | undefined,
  proToken: string | undefined,
  gatewaySshKey: tls.PrivateKey,
) {
  const { name } = edge;
  const udpPorts = [edge.hysteria.port, ...edge.hysteria.altPorts];

  const { addresses, connection, server, vpsIp } = edge.host
    ? existingBox(edge, edge.host, udpPorts, gatewaySshKey)
    : hetznerBox(edge, udpPorts);

  createNetworkTuning(name, connection, server);
  createNetworkHardening(name, connection, server);

  createAutomaticPatching(
    name,
    connection,
    server,
    // Ubuntu Pro only on boxes made here: another provider's may be Debian,
    // and a seat is not worth spending on a box this stack does not own.
    proToken && !edge.host ? pulumi.secret(proToken) : undefined,
  );

  if (adminSshKey) {
    createAdminSshAccess(name, connection, server, adminSshKey);
  }

  const reachable = { ...hosts, addresses: [...hosts.addresses, ...addresses] };
  const opts = { name, dependsOn: [server], replaceWith: [server] };

  const hysteria = createHysteriaSystemd(
    connection,
    edge.hysteria,
    users,
    reachable,
    opts,
  );

  // REALITY with an external decoy — parse through XrayConfSchema so the pinned
  // xray version default applies.
  const xray = createXraySystemd(
    connection,
    XrayConfSchema.parse({
      dest: edge.reality.dest,
      // One name, not a list: an edge's dest IS the site it mimics, so a second
      // SNI would be one dest cannot serve a real cert for.
      serverNames: [edge.reality.serverName],
    }),
    users,
    reachable,
    opts,
  );

  return { hysteria, name, server, vpsIp, xray };
}

/**
 * A Hetzner VPS made here, behind an hcloud firewall: SSH, REALITY's TCP/443
 * and the Hysteria2 UDP ports.
 */
function hetznerBox(edge: z.infer<typeof EdgeConfSchema>, udpPorts: number[]) {
  const { name } = edge;

  const sshKey = new tls.PrivateKey(`${name}-ssh-key`, {
    algorithm: "ED25519",
  });

  const hcloudSshKey = new hcloud.SshKey(name, {
    publicKey: sshKey.publicKeyOpenssh,
  });

  const firewall = new hcloud.Firewall(name, {
    rules: [
      inboundRule("SSH", 22),
      inboundRule("HTTPS / REALITY", 443),
      ...udpPorts.map((port, i) =>
        inboundRule(
          i === 0 ? "Hysteria2 QUIC" : `Hysteria2 QUIC (alt ${port})`,
          port,
          "udp",
        ),
      ),
    ],
  });

  const server = new hcloud.Server(name, {
    firewallIds: [firewall.id.apply((id) => Number(id))],
    image: edge.image,
    location: edge.location,
    serverType: edge.serverType,
    sshKeys: [hcloudSshKey.id.apply((id) => id.toString())],
  });

  const connection = {
    host: server.ipv4Address,
    hostKey: edge.hostKey,
    privateKey: sshKey.privateKeyOpenssh,
    user: "root",
  };

  // Here and not on another provider's box: a kernel swap and reboot there
  // depends on a boot setup this stack has never seen, for no gain to an entry
  // box.
  createMainlineKernel(name, connection, server);

  return {
    addresses: [server.ipv4Address, server.ipv6Address],
    connection,
    server,
    vpsIp: server.ipv4Address,
  };
}

/**
 * A box someone provisioned at another provider, reached with the gateway's
 * key. Nothing sits in front of it, so it gets the openings an hcloud firewall
 * would give as a host firewall, and password login is turned off.
 */
function existingBox(
  { hostKey, ipv6, name }: z.infer<typeof EdgeConfSchema>,
  host: string,
  udpPorts: number[],
  gatewaySshKey: tls.PrivateKey,
) {
  const { connection, server } = createExistingBox(
    name,
    host,
    hostKey,
    gatewaySshKey.privateKeyOpenssh,
  );
  createKeyOnlySsh(name, connection, server);
  createHostFirewall(name, connection, server, { tcp: [443], udp: udpPorts });
  return {
    addresses: ipv6 ? [host, ipv6] : [host],
    connection,
    server,
    vpsIp: pulumi.output(host),
  };
}
