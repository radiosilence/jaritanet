import {
  createAdminSshAccess,
  createAppArmorStackingWorkaround,
  createAutomaticPatching,
  createJournalLimit,
  createK3s,
  createKeyOnlySsh,
  createMainlineKernel,
  createNetworkHardening,
  createNetworkTuning,
  createUdpPortHop,
  inboundRule,
} from "@jaritanet/hetzner";
import { STUN_PORT } from "./netbird.ts";
import { TEXTFILE_DIR } from "@jaritanet/metrics";
import * as hcloud from "@pulumi/hcloud";
import * as pulumi from "@pulumi/pulumi";
import * as tls from "@pulumi/tls";
import type * as z from "zod";
import type { GatewayConfSchema } from "./schemas.ts";

/**
 * Provisions the Hetzner VPS the cluster and the transports run on.
 *
 * Over SSH this sets up the host: tuning, patching, admin SSH access
 * and k3s. The transports and the DNS cache are pods in that cluster, deployed
 * from main.ts, which also labels the node as a VPN entry through the cluster's
 * own API.
 *
 * Everything in `opts` is passed in rather than read from the environment here:
 * the modules this composes take their inputs as arguments, and a function that
 * reaches for `process.env` halfway down cannot be tested or reused.
 */
export function createGateway(
  gateway: z.infer<typeof GatewayConfSchema>,
  {
    adminSshKey,
    clusterName,
    proToken,
  }: {
    adminSshKey?: string;
    clusterName: string;
    proToken?: string;
  },
) {
  const sshKey = new tls.PrivateKey("gateway-ssh-key", {
    algorithm: "ED25519",
  });

  const hcloudSshKey = new hcloud.SshKey("gateway", {
    publicKey: sshKey.publicKeyOpenssh,
  });

  const firewall = new hcloud.Firewall("gateway", {
    rules: [
      inboundRule("SSH", 22),
      inboundRule("HTTP", 80),
      inboundRule("NetBird STUN", STUN_PORT, "udp"),
      inboundRule("HTTPS", 443),
      // dither's name server, which answers for api.frame.io and nothing else.
      inboundRule("DNS for cameras", 53, "udp"),
      inboundRule("DNS for cameras over TCP", 53),
      inboundRule("NetBird direct connections", 41820, "udp"),
      inboundRule("k3s API server", 6443),
      ...(gateway.hysteria
        ? [
            inboundRule("Hysteria2 QUIC", gateway.hysteria.port, "udp"),
            ...gateway.hysteria.altPorts.map((port) =>
              inboundRule(`Hysteria2 QUIC (alt ${port})`, port, "udp"),
            ),
            // The hop range, as the redirect below receives it.
            ...(gateway.hysteria.hop
              ? [
                  inboundRule(
                    "Hysteria2 QUIC (port hopping)",
                    `${gateway.hysteria.hop.from}-${gateway.hysteria.hop.to}`,
                    "udp",
                  ),
                ]
              : []),
          ]
        : []),
      ...(gateway.xray?.altPorts ?? []).map((port) =>
        inboundRule(`REALITY (alt ${port})`, port),
      ),
      ...(gateway.xray?.xhttpRealityPort
        ? [inboundRule("XHTTP over REALITY", gateway.xray.xhttpRealityPort)]
        : []),
    ],
  });

  const server = new hcloud.Server(
    "gateway",
    {
      firewallIds: [firewall.id.apply((id) => Number(id))],
      image: gateway.image,
      location: gateway.location,
      name: gateway.name,
      serverType: gateway.serverType,
      sshKeys: [hcloudSshKey.id.apply((id) => id.toString())],
      // Nothing to provision at creation: everything is installed over SSH
      // afterwards, so it can be changed without replacing the box.
      userData: "#!/bin/bash\ntrue\n",
    },
    {
      // NOT replaceOnChanges for serverType: within one architecture hcloud
      // resizes in place, which keeps the IP and the on-box REALITY key — so no
      // client profile changes. Only a cross-architecture move (x86 to ARM)
      // needs a new machine, and Hetzner rejects that as a resize with
      // "server type has incompatible architecture".
      //
      // deleteBeforeReplace still matters for the cases that *do* replace
      // (image, location, ssh key): Hetzner server names are unique, so the
      // default create-then-delete would collide with itself.
      deleteBeforeReplace: true,
    },
  );

  const connection = {
    host: server.ipv4Address,
    hostKey: gateway.hostKey,
    privateKey: sshKey.privateKeyOpenssh,
    user: "root",
  };

  createNetworkTuning("gateway", connection, server);
  createNetworkHardening("gateway", connection, server);
  createAppArmorStackingWorkaround("gateway", connection, server);
  createJournalLimit("gateway", connection, server);
  createUdpPortHop(
    "gateway",
    connection,
    server,
    gateway.hysteria?.hop && {
      ...gateway.hysteria.hop,
      port: gateway.hysteria.port,
    },
  );

  createAutomaticPatching(
    "gateway",
    connection,
    server,
    proToken ? pulumi.secret(proToken) : undefined,
  );
  // Cilium agent health, on the node itself; see createMainlineKernel.
  createMainlineKernel("gateway", connection, server, {
    healthUrl: "http://127.0.0.1:9879/healthz",
    metricsDir: TEXTFILE_DIR,
  });

  const adminSsh = adminSshKey
    ? [createAdminSshAccess("gateway", connection, server, adminSshKey)]
    : [];
  createKeyOnlySsh("gateway", connection, server, adminSsh);

  const apiHost = server.ipv4Address;
  const k3s = createK3s(connection, server, gateway.k3s, apiHost, clusterName);

  return {
    apiHost,
    connection,
    k3s,
    server,
    sshKey,
    vpsIp: server.ipv4Address,
  };
}
