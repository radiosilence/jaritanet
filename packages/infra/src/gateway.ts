import {
  createAdminSshAccess,
  createAppArmorStackingWorkaround,
  createAutomaticPatching,
  createJournalLimit,
  createK3s,
  createMainlineKernel,
  createNetworkHardening,
  createNetworkTuning,
  createUdpPortHop,
  inboundRule,
} from "@jaritanet/hetzner";
import { TEXTFILE_DIR } from "@jaritanet/metrics";
import { createTailscaleSystemd } from "@jaritanet/vpn";
import * as hcloud from "@pulumi/hcloud";
import * as pulumi from "@pulumi/pulumi";
import * as tls from "@pulumi/tls";
import type * as z from "zod";
import type { GatewayConfSchema } from "./schemas.ts";

/**
 * Provisions the Hetzner VPS the cluster and the transports run on.
 *
 * Over SSH this sets up the host: tuning, patching, admin SSH access, tailscaled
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
    magicdnsSuffix = "",
    tailnetAuthKey,
    tailnetApi,
  }: {
    adminSshKey?: string;
    clusterName: string;
    proToken?: string;
    magicdnsSuffix?: string;
    tailnetAuthKey?: string;
    // Lets a rebuilt box take back its tailnet name; see
    // createTailscaleSystemd. Without it a rebuild registers as `<name>-1`
    // and `apiHost` names the dead device until it is deleted by hand.
    tailnetApi?: {
      clientId: pulumi.Input<string>;
      clientSecret: pulumi.Input<string>;
    };
  },
) {
  const sshKey = new tls.PrivateKey("gateway-ssh-key", {
    algorithm: "ED25519",
  });

  const hcloudSshKey = new hcloud.SshKey("gateway", {
    publicKey: sshKey.publicKeyOpenssh,
  });

  // The API server is addressed by its MagicDNS name only when all three are
  // set; otherwise the kubeconfig uses the public IP, which then needs 6443
  // open. Both the firewall and `apiHost` read this, so they cannot disagree.
  const apiTailnetName =
    gateway.k3s.apiViaTailnet && gateway.tailnet && magicdnsSuffix
      ? `${gateway.tailnet.hostname}.${magicdnsSuffix}`
      : undefined;

  const firewall = new hcloud.Firewall("gateway", {
    rules: [
      inboundRule("SSH", 22),
      inboundRule("HTTP", 80),
      inboundRule("HTTPS", 443),
      // tailscaled's direct-connection port. Without it, peers behind NAT
      // often fail to punch through and fall back to a DERP relay, which
      // caps throughput; the cluster's own traffic to the home node rides
      // the tailnet too.
      inboundRule("Tailscale direct connections", 41641, "udp"),
      ...(!apiTailnetName ? [inboundRule("k3s API server", 6443)] : []),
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
    privateKey: sshKey.privateKeyOpenssh,
    user: "root",
  };

  createNetworkTuning("gateway", connection, server);
  createNetworkHardening("gateway", connection, server);
  createAppArmorStackingWorkaround("gateway", connection, server);
  createJournalLimit("gateway", connection, server);
  if (gateway.hysteria?.hop) {
    createUdpPortHop("gateway", connection, server, {
      ...gateway.hysteria.hop,
      port: gateway.hysteria.port,
    });
  }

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

  if (adminSshKey) {
    createAdminSshAccess("gateway", connection, server, adminSshKey);
  }

  // Tailnet relay: only when configured and an auth key is present, so
  // enabling `tailnet` in config before the secret is set is a safe no-op.
  // Not a pod like the transports: this is not something the cluster serves
  // but the substrate it stands on. Cilium addresses nodes
  // by their tailnet IP because the home node has no other reachable address,
  // so tailscaled has to exist before k3s installs — which rules out running it
  // as a pod in the cluster it is a precondition for.
  const tailscale =
    gateway.tailnet && tailnetAuthKey
      ? createTailscaleSystemd(
          connection,
          gateway.tailnet,
          pulumi.secret(tailnetAuthKey),
          { dependsOn: [server], replaceWith: [server] },
          tailnetApi,
        )
      : undefined;

  // Reachable over the tailnet when there is one, else the public IP. The
  // certificate covers whichever is used, so the kubeconfig verifies properly
  // in both cases rather than falling back to insecure-skip-tls-verify.
  const apiHost = apiTailnetName ?? server.ipv4Address;

  const k3s = createK3s(
    connection,
    server,
    gateway.k3s,
    apiHost,
    clusterName,
    tailscale ? [tailscale] : [],
  );

  return {
    apiHost,
    connection,
    k3s,
    server,
    sshKey,
    tailscale,
    vpsIp: server.ipv4Address,
  };
}
