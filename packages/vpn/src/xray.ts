import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import type * as z from "zod";
import type { XrayConfSchema } from "./xray.schemas.ts";
import type { VpnUser } from "./users.ts";
import { guestFinalRules, type Hosts, MESH_CIDR } from "./destinations.ts";
import { sha256hex } from "@jaritanet/k8s";
import { realityKeypair, XHTTP_REALITY_PATH } from "./reality.ts";
import { VERSIONS } from "./versions.ts";
import {
  type EntryKeys,
  entryScheduling,
  type EntryPlacement,
} from "./placement.ts";

/**
 * The private destinations the `direct` freedom outbound may dial, as its
 * `finalRules`.
 *
 * Since Xray 26, freedom blackholes every private and loopback destination
 * (Xray's built-in private list, which includes 127/8, 100.64/10 and fc00::/7)
 * for connections from a vless inbound, unless a `finalRules` entry matches
 * first. The rules run in order and the first match decides; only when none
 * matches does the built-in private block apply, so anything not listed here
 * stays blackholed.
 *
 * Only loopback DNS and NetBird peers are reachable by administrators.
 */
export const FREEDOM_FINAL_RULES = [
  { action: "allow", network: "tcp,udp", port: "53", ip: ["127.0.0.1/32"] },
  { action: "allow", ip: [MESH_CIDR] },
];

/**
 * Where Xray sends each user's traffic: a guest's through an outbound with
 * limits of its own, an administrator's through `direct`. The rule matches a
 * client's `email`, which is its user name.
 */
export function xrayEgress(users: VpnUser[], addresses: string[]) {
  const guests = users.filter((u) => u.role === "guest").map((u) => u.name);
  return {
    outbounds: [
      {
        protocol: "freedom",
        tag: "direct",
        settings: { finalRules: FREEDOM_FINAL_RULES },
      },
      {
        protocol: "freedom",
        tag: "guest",
        settings: { finalRules: guestFinalRules(addresses) },
      },
    ],
    routing: {
      rules: [
        // Without guests there is no rule: an empty list matches everyone.
        ...(guests.length ? [{ user: guests, outboundTag: "guest" }] : []),
        { network: "tcp,udp", outboundTag: "direct" },
      ],
    },
  };
}

/** One entry node's REALITY inbound: the node, its keys, and what it presents. */
export type XrayEntry = EntryKeys & { xray: z.infer<typeof XrayConfSchema> };

/**
 * Xray-core (VLESS-Vision-REALITY), in the cluster on the nodes it fronts.
 *
 * Behaviourally the same inbound as the systemd unit in xray-systemd.ts — same
 * :443, same guest limits, same `dest` handoff — with one deliberate change:
 * the REALITY keypair, the shortId and every client UUID are Pulumi-held rather
 * than minted on the box. That is what makes this a container at all. An on-box
 * key cannot follow a rescheduled pod, and reading it back over SSH is the
 * coupling this whole move exists to remove. The cost is that the private key
 * now lives in Pulumi state as well as on the machine using it (see
 * realityKeypair).
 *
 * One DaemonSet serves every entry node, each with its own config. What a node
 * presents (`dest`, its server names, whether it carries the CDN entry) is a
 * fact about that node, so each `XrayEntry` renders to `<node>.json` in one
 * Secret and the pod reads the file named after the node it landed on. The
 * REALITY keypair, shortId and user UUIDs are the node's own. A node labelled as an entry with no config fails to start
 * rather than serving another node's identity.
 *
 * `hostNetwork` is required, not incidental. The inbound has to see real client
 * source addresses, it has to own the host's :443, and on the gateway `dest` is
 * a *loopback* address — 127.0.0.1:8443, which is Traefik's hostPort. Inside a
 * pod netns that would be the pod's own loopback and every non-client TLS
 * handshake would fail.
 *
 * A DaemonSet, not a Deployment: with hostNetwork two replicas can never share a
 * node, so "one per matching node" is the shape, and it makes the port exclusion
 * a property of the primitive rather than something `strategy: Recreate` has to
 * work around.
 *
 * Runs as root with NET_BIND_SERVICE rather than as the image's uid 65532: a
 * capability added to a non-root container lands in the permitted set but not
 * the ambient one, and `allowPrivilegeEscalation: false` closes the file-caps
 * route as well, so a non-root xray cannot bind :443 at all.
 *
 * Nothing here is needed for hardware crypto. `xray version` reports a plain
 * `go1.26.1 linux/amd64` build, and Go picks AES-NI and AVX2 for AES-GCM and
 * ChaCha20 by runtime CPU detection rather than at build time. Those are CPU
 * instructions: no device, no capability, and seccomp filters syscalls, not
 * instructions, so `RuntimeDefault` cannot cost anything here. Written down so
 * nobody later "fixes" throughput by granting privileges it never needed.
 */
export function createXray(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  entries: XrayEntry[],
  users: VpnUser[],
  entry: EntryPlacement,
  hosts: Hosts,
  // Changing this reissues every credential here; see credentialRotation.
  rotation: string,
  dependsOn: pulumi.Resource[] = [],
) {
  const keepers = { rotation };

  const createKeys = (prefix: string) => {
    const shortId = new random.RandomId(`${prefix}xray-short-id`, {
      byteLength: 8,
      keepers,
    });

    // 32 bytes of state, from which the x25519 pair is derived on every run.
    // Generating the pair itself would mint a new key each deploy and invalidate
    // every client profile with it.
    const seed = new random.RandomBytes(`${prefix}xray-reality-seed`, {
      length: 32,
      keepers,
    });

    // One UUID per user, keyed on the (stable) user name so adding or removing a
    // user only churns that user's resource. `email` tags the client for routing.
    const uuids: Record<string, pulumi.Output<string>> = {};
    for (const u of users) {
      uuids[u.name] = new random.RandomUuid(`${prefix}xray-uuid-${u.name}`, {
        keepers,
      }).result;
    }

    return {
      keypair: seed.hex.apply((hex) => realityKeypair(Buffer.from(hex, "hex"))),
      shortId: shortId.hex,
      uuids,
    };
  };
  const keys = Object.fromEntries(
    entries.map(({ node, keyPrefix }) => [node, createKeys(keyPrefix)]),
  );

  // The CDN reaches the XHTTP inbound through Traefik, which runs only beside
  // the gateway's REALITY, so one node at most can carry it.
  const cdnEntries = entries.filter((e) => e.xray.xhttp);
  if (cdnEntries.length > 1) {
    throw new Error(
      `xray.xhttp is set on ${cdnEntries.map((e) => e.node).join(", ")}: only one node can carry the CDN entry`,
    );
  }
  const cdn = cdnEntries[0]?.xray.xhttp;

  // Two listeners on one port and Xray cannot start, which takes every entry
  // on that node down with it. This covers Xray's own inbounds and a loopback
  // `dest`, which is Traefik's hostPort on the gateway; other host listeners
  // are not known here. Checked here rather than in the schema because the
  // entry nodes pick fields from it, and zod refuses to pick from a refined one.
  for (const { node, xray } of entries) {
    const loopbackDest = /^(127\.[0-9.]+|localhost|\[::1\]):(\d+)$/.exec(
      xray.dest,
    );
    const ports = [
      443,
      ...xray.altPorts,
      ...(xray.xhttpRealityPort ? [xray.xhttpRealityPort] : []),
      ...(xray.xhttp ? [xray.xhttp.port] : []),
      ...(loopbackDest ? [Number(loopbackDest[2])] : []),
    ];
    if (new Set(ports).size !== ports.length) {
      throw new Error(
        `xray on ${node} listens twice on one port: ${ports.join(", ")}`,
      );
    }
  }

  // The path is what keeps the XHTTP inbound from answering anyone who finds
  // the CDN hostname, so it lives in state rather than in the repository.
  const xhttpPath = cdn
    ? new random.RandomString("xray-xhttp-path", {
        length: 24,
        special: false,
        keepers,
      }).result.apply((s) => `/${s}`)
    : undefined;

  const configs = pulumi
    .all([pulumi.output(keys), xhttpPath ?? "", pulumi.all(hosts.addresses)])
    .apply(([resolved, path, addresses]) =>
      Object.fromEntries(
        entries.map(({ node, xray }) => [
          `${node}.json`,
          JSON.stringify(
            {
              log: { loglevel: "warning" },
              inbounds: [
                // The same inbound on each of its ports.
                ...[443, ...xray.altPorts].map((port) => ({
                  listen: "0.0.0.0",
                  port,
                  protocol: "vless",
                  settings: {
                    clients: users.map((u) => ({
                      id: resolved[node].uuids[u.name],
                      email: u.name,
                      flow: "xtls-rprx-vision",
                    })),
                    decryption: "none",
                  },
                  streamSettings: {
                    network: "tcp",
                    security: "reality",
                    realitySettings: {
                      show: false,
                      dest: xray.dest,
                      // PROXY protocol v1 to the relay target, so it sees the real
                      // client rather than this node. Only for our own Traefik on
                      // loopback, which trusts it (@jaritanet/ingress); a decoy
                      // site elsewhere would take the header for garbage.
                      xver: /^(127\.|localhost:|\[::1\]:)/.test(xray.dest)
                        ? 1
                        : 0,
                      serverNames: xray.serverNames,
                      privateKey: resolved[node].keypair.privateKey,
                      shortIds: [resolved[node].shortId],
                    },
                  },
                  // `user`-scoped routing only resolves once the inbound sniffs the
                  // flow. `routeOnly` routes on the sniffed destination without
                  // rewriting it.
                  sniffing: {
                    enabled: true,
                    destOverride: ["http", "tls", "quic"],
                    routeOnly: true,
                  },
                })),
                // The Vision inbound's REALITY settings and users, on XHTTP and
                // open to the internet on its own port. No `flow`: Vision needs
                // the raw TLS stream, which XHTTP is not. Padding is XHTTP's
                // default on both ends; how connections are reused is the
                // client's XMUX setting. The path is fixed, since REALITY
                // already turns away anyone without the key.
                ...(xray.xhttpRealityPort
                  ? [
                      {
                        listen: "0.0.0.0",
                        port: xray.xhttpRealityPort,
                        protocol: "vless",
                        settings: {
                          clients: users.map((u) => ({
                            id: resolved[node].uuids[u.name],
                            email: u.name,
                          })),
                          decryption: "none",
                        },
                        streamSettings: {
                          network: "xhttp",
                          xhttpSettings: { path: XHTTP_REALITY_PATH },
                          security: "reality",
                          realitySettings: {
                            show: false,
                            dest: xray.dest,
                            xver: /^(127\.|localhost:|\[::1\]:)/.test(xray.dest)
                              ? 1
                              : 0,
                            serverNames: xray.serverNames,
                            privateKey: resolved[node].keypair.privateKey,
                            shortIds: [resolved[node].shortId],
                          },
                        },
                        sniffing: {
                          enabled: true,
                          destOverride: ["http", "tls", "quic"],
                          routeOnly: true,
                        },
                      },
                    ]
                  : []),
                // Reached only through Traefik, which terminates the CDN's TLS
                // and forwards the secret path here in the clear. All interfaces
                // because Traefik is a pod and dials the node's address, not its
                // loopback; the cloud firewall keeps the port off the internet.
                // No `flow`: Vision needs the raw TLS stream, which XHTTP is not.
                // The same users under the same emails, so the guest rule below
                // applies here as it does to REALITY.
                ...(xray.xhttp
                  ? [
                      {
                        listen: "0.0.0.0",
                        port: xray.xhttp.port,
                        protocol: "vless",
                        settings: {
                          clients: users.map((u) => ({
                            id: resolved[node].uuids[u.name],
                            email: u.name,
                          })),
                          decryption: "none",
                        },
                        streamSettings: {
                          network: "xhttp",
                          xhttpSettings: { path, mode: "packet-up" },
                        },
                        sniffing: {
                          enabled: true,
                          destOverride: ["http", "tls", "quic"],
                          routeOnly: true,
                        },
                      },
                    ]
                  : []),
              ],
              ...xrayEgress(users, addresses),
            },
            null,
            2,
          ),
        ]),
      ),
    );

  // Pulumi replaces a Secret whose contents change. Named by Pulumi, the new one
  // exists before the DaemonSet moves to it, and the pods roll one node at a
  // time; under a fixed name the old one, and the DaemonSet with it, would have
  // to go first.
  const secret = new k8s.core.v1.Secret(
    "xray-config",
    {
      metadata: { namespace },
      stringData: configs,
    },
    { provider },
  );

  const app = "xray";
  new k8s.apps.v1.DaemonSet(
    app,
    {
      metadata: { name: app, namespace },
      spec: {
        selector: { matchLabels: { app } },
        // A new pod must stay up this long before the next node is touched, so a
        // config it exits on stops at one entry.
        minReadySeconds: 10,
        // maxUnavailable 1 / maxSurge 0 is the DaemonSet default, set here
        // because it is load-bearing rather than incidental: the old pod must be
        // deleted before the replacement is created, or the new one waits
        // forever on a :443 the old one still holds. Traefik sat 20 days on a
        // stale pod for exactly this reason, silently ignoring chart bumps.
        updateStrategy: {
          type: "RollingUpdate",
          rollingUpdate: { maxUnavailable: 1, maxSurge: 0 },
        },
        template: {
          metadata: {
            labels: { app },
            // A mounted Secret changing does not restart xray, which reads its
            // config once at exec. Without this a rotated UUID would be in the
            // Secret and not in the running process. One hash over every
            // node's config, so a change to one node's identity rolls them all,
            // one at a time.
            annotations: {
              "jaritanet/config": sha256hex(
                configs.apply((c) => JSON.stringify(c)),
              ).apply((h) => h.slice(0, 16)),
            },
          },
          spec: {
            // See above: real source addresses, the host's :443, and a `dest`
            // that has to mean the host's loopback.
            hostNetwork: true,
            // The node's resolver (k3s's `--resolv-conf`), not the cluster's:
            // `dest` and every client destination resolve where the traffic
            // leaves, and an external `dest` is looked up on every handshake.
            dnsPolicy: "Default",
            automountServiceAccountToken: false,
            // Entries are chosen per node, not per cluster: `lady` is a node
            // and must not answer :443 by virtue of being one.
            ...entryScheduling(entry),
            containers: [
              {
                name: app,
                image: VERSIONS.xray,
                // The node's own config, by name; see the docblock.
                args: ["-config", "/etc/xray/$(NODE_NAME).json"],
                env: [
                  {
                    name: "NODE_NAME",
                    valueFrom: { fieldRef: { fieldPath: "spec.nodeName" } },
                  },
                ],
                // A CPU *request* and no CPU limit. A limit is enforced by CFS
                // throttling — once the quota is spent the process is stopped
                // until the next 100ms window, which on a tunnel is periodic
                // latency spikes and stalled transfers rather than a clean
                // slowdown. A request is a scheduler share: it guarantees this a
                // floor when k3s, Traefik and the MCP stack are all busy, and
                // lets it burst into whatever is idle.
                //
                // Memory keeps a real limit — it is not compressible, and OOM is
                // better than swapping the whole cluster to death. 1Gi because
                // buffers scale with concurrent streams: rathole, which only
                // shuffles bytes, was OOMKilled at 64Mi, and this holds TLS
                // state per connection on top of that. The request is what it
                // measures with headroom, so the ceiling reserves nothing.
                resources: {
                  // Re-encrypts every byte it relays, so this is the one
                  // CPU-bound workload here: ~920Mbit measured through the
                  // tunnel at this request.
                  requests: { cpu: "750m", memory: "80Mi" },
                  limits: { memory: "1Gi" },
                },
                volumeMounts: [
                  { name: "config", mountPath: "/etc/xray", readOnly: true },
                ],
                securityContext: {
                  runAsUser: 0,
                  allowPrivilegeEscalation: false,
                  seccompProfile: { type: "RuntimeDefault" },
                  capabilities: {
                    drop: ["ALL"],
                    // :443 is privileged. Nothing else here touches the host.
                    add: ["NET_BIND_SERVICE"],
                  },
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
    { provider, dependsOn },
  );

  // What Traefik routes the CDN hostname's secret path to. The pod is
  // hostNetwork, so its endpoint is the node's address and the inbound's port.
  // Named `<x>-service` because that is what createIngressRoute dials.
  //
  // Every entry node's pod matches the selector, and only the CDN node's
  // listens on the port, so the traffic has to stay on the node it arrived at:
  // Traefik runs beside the gateway's REALITY, which is the node carrying the
  // CDN entry, and `Local` keeps it there. That holds only for traffic sent to
  // the cluster IP, so the route sets Traefik's `nativeLB`: by default Traefik
  // balances over the endpoints itself, and every other request went to an
  // entry node with nothing on the port.
  if (cdn) {
    new k8s.core.v1.Service(
      "xray-xhttp",
      {
        metadata: { name: "xray-xhttp-service", namespace },
        spec: {
          selector: { app },
          internalTrafficPolicy: "Local",
          ports: [{ port: 80, targetPort: cdn.port }],
        },
      },
      { provider },
    );
  }

  return {
    // What clients need to dial each node.
    clients: Object.fromEntries(
      Object.entries(keys).map(([node, { keypair, shortId, uuids }]) => [
        node,
        {
          // Not a secret, and a stack output. Without unsecret it inherits the
          // seed's secretness through the derivation.
          publicKey: pulumi.unsecret(keypair.apply((kp) => kp.publicKey)),
          shortId,
          uuids,
        },
      ]),
    ),
    xhttpPath,
  };
}
