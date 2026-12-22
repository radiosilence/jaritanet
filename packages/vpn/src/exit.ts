import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import { sha256hex } from "@jaritanet/k8s";
import { EXIT_ACL } from "./destinations.ts";
import { nodeByName } from "./placement.ts";
import { VERSIONS } from "./versions.ts";

/** An exit with its host port resolved (see deriveExitPort). */
export type ResolvedExit = {
  country?: string;
  name: string;
  node: string;
  port: number;
  method: string;
  server: string;
};

/**
 * Deterministic host port from the exit name (djb2 → 20000–29999), so you
 * never hand-pick plumbing. Stable per name and order-independent; a config
 * `port` override wins, and main asserts the resolved set is collision-free.
 */
export function deriveExitPort(name: string): number {
  let h = 5381;
  for (const ch of name) h = ((h << 5) + h + ch.charCodeAt(0)) >>> 0;
  return 20000 + (h % 10000);
}

/**
 * A k8s egress exit: ss-rust on the node whose address the traffic should
 * leave from, reached over NetBird by whichever entry the client picked.
 *
 * `hostNetwork` is the mechanism, not a shortcut. In the node's own namespace
 * the host stack picks the source address by routing, so nothing masquerades
 * the flow and a home node egresses its residential ISP address — the one
 * thing a datacentre range can never be. It is also what puts `wt0` in the
 * pod's namespace, so the port an entry dials is the node's NetBird
 * address rather than a ClusterIP the overlay would have to carry.
 *
 * A DaemonSet for the reason samba and the transports are: the host port is
 * exclusive, so two replicas can never share a node and `maxSurge: 0` follows
 * — the old pod must be gone before the replacement can bind.
 *
 * No kernel forwarding and no return-path routing on a remote box: ss-rust
 * owns both ends of every flow. An offline node is a dial that fails at a
 * named address, which is what a manually-selected exit needs — `exit-select`
 * has a human for failover, and a connection that establishes and then
 * swallows packets is the failure they read worst.
 *
 * The ss password is a single Pulumi secret consumed here (server Secret) and
 * by the client outbound (see singbox) — one source, no drift. Returns the
 * exit's coordinates for the client profile.
 */
export function createExit(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  exit: ResolvedExit,
  // A machine reserved for the VPN by this taint can still host its exit.
  reservedTaint: string,
) {
  const name = `exit-${exit.name}`;

  const password = new random.RandomPassword(`${name}-ss`, {
    length: 32,
    special: false,
  });

  const config = password.result.apply((pw) =>
    JSON.stringify({
      server: "0.0.0.0",
      server_port: exit.port,
      method: exit.method,
      password: pw,
      // TCP + UDP on one port, so ss carries UDP
      // associations traverse the exit — QUIC/HTTP3 egress at the exit, not direct.
      mode: "tcp_and_udp",
      acl: "/etc/shadowsocks/exit.acl",
    }),
  );
  const configHash = sha256hex(config.apply((c) => c + EXIT_ACL));

  // Secret, not ConfigMap: config.json embeds the ss password in cleartext.
  // Named by Pulumi so that the DaemonSet updates in place; see xray.ts.
  const secret = new k8s.core.v1.Secret(
    `${name}-config`,
    {
      metadata: { namespace },
      stringData: { "config.json": config, "exit.acl": EXIT_ACL },
    },
    { provider },
  );

  new k8s.apps.v1.DaemonSet(
    name,
    {
      metadata: { name, namespace },
      spec: {
        selector: { matchLabels: { app: name } },
        updateStrategy: {
          type: "RollingUpdate",
          rollingUpdate: { maxUnavailable: 1, maxSurge: 0 },
        },
        template: {
          // Roll the pod when the ss config (password/method/port) changes.
          metadata: {
            annotations: { "jaritanet/config-hash": configHash },
            labels: { app: name },
          },
          spec: {
            hostNetwork: true,
            // The node's resolver, not the cluster's: ss-rust resolves the
            // destination names its clients send it, and those should be
            // answered where the traffic egresses, not in Germany.
            //
            // This only resolves anything *because* of hostNetwork above, and
            // the two cannot be separated. A seeded agent sets no
            // `--resolv-conf`, so `Default` hands the pod the host's
            // /etc/resolv.conf — `nameserver 127.0.0.53`, the systemd-resolved
            // stub — which answers only where that address is a real listener,
            // i.e. the host's namespace. Drop hostNetwork and it becomes the
            // pod's own loopback with nothing behind it, which is the SERVFAIL
            // trap k3s.ts already documents for coredns.
            dnsPolicy: "Default",
            automountServiceAccountToken: false,
            affinity: nodeByName(exit.node),
            tolerations: [
              { key: reservedTaint, operator: "Exists", effect: "NoSchedule" },
            ],
            containers: [
              {
                name: "ssserver",
                image: VERSIONS.ssRust,
                command: ["ssserver", "-c", "/etc/shadowsocks/config.json"],
                volumeMounts: [
                  {
                    name: "config",
                    mountPath: "/etc/shadowsocks",
                    readOnly: true,
                  },
                ],
                resources: {
                  requests: { cpu: "10m", memory: "32Mi" },
                  limits: { memory: "1Gi" },
                },
                // Its port is above 1024, so on the host network it needs
                // neither root nor a capability.
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: 65534,
                  runAsGroup: 65534,
                  allowPrivilegeEscalation: false,
                  seccompProfile: { type: "RuntimeDefault" },
                  capabilities: { drop: ["ALL"] },
                },
              },
            ],
            volumes: [
              { name: "config", secret: { secretName: secret.metadata.name } },
            ],
          },
        },
      },
    },
    { provider },
  );

  return {
    country: exit.country,
    method: exit.method,
    name: exit.name,
    password: password.result,
    port: exit.port,
    server: exit.server,
  };
}
