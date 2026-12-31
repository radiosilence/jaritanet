import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256hex } from "@jaritanet/k8s";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { VERSIONS } from "./versions.ts";
import {
  type EntryKeys,
  entryNodeScheduling,
  type EntryPlacement,
} from "./placement.ts";

/**
 * The only roots unbound trusts for its upstream: SSL.com, which issues
 * cloudflare-dns.com, in both key types and both generations. A full public bundle would let
 * any of a hundred-odd CAs, or a compromised intermediate cross-signed by one,
 * forge the resolver for every client of the tunnel. Cloudflare changing CA
 * fails closed — every upstream query errors and serve-expired carries the
 * cache for a day — so the remedy is replacing this file, not widening it.
 */
export const UPSTREAM_ROOTS = readFileSync(
  join(import.meta.dirname, "unbound-roots.pem"),
  "utf8",
);

/**
 * The caching DNS resolver of each VPN entry, as a pod rather than an apt install.
 *
 * Clients do not reach this directly: their sing-box profile points DNS at
 * `127.0.0.1:53` with a detour through the tunnel, so the query arrives at the
 * *entry's* loopback. That is the whole security model — unbound listens only
 * on loopback and has no public attack surface — and it is why this needs
 * `hostNetwork`. Inside a pod network namespace, `127.0.0.1` would be the pod's
 * own loopback and nothing would ever reach it.
 *
 * Upstream is Cloudflare over DoT, so there is no cleartext DNS anywhere: the
 * client-to-gateway leg is the tunnel, the gateway-to-resolver leg is TLS.
 * Prefetch and serve-expired keep the hot set warm, so a client cache miss is
 * answered from a Germany-local cache in one tunnel RTT rather than a fresh
 * recursion from wherever the client happens to be.
 *
 * A DaemonSet per entry, as for Xray. In one across them all, the pod of an entry
 * that is down would use up its `maxUnavailable` and hold every other entry's
 * update back. Raising that would restart every resolver at once, and take them
 * all down with a version that does not start.
 *
 * Replaces an SSH command that apt-installed unbound and wrote a heredoc — one
 * of five that ran in parallel and fought each other for the dpkg lock.
 */
export function createUnbound(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  entries: EntryKeys[],
  entry: EntryPlacement,
  dependsOn: pulumi.Resource[] = [],
) {
  const conf = `server:
  interface: 127.0.0.1
  port: 53
  do-ip6: no
  access-control: 127.0.0.0/8 allow
  prefetch: yes
  prefetch-key: yes
  serve-expired: yes
  serve-expired-ttl: 86400
  cache-min-ttl: 120
  cache-max-ttl: 86400
  msg-cache-size: 64m
  rrset-cache-size: 128m
  num-threads: 2
  so-reuseport: yes
  qname-minimisation: yes
  hide-identity: yes
  hide-version: yes
  # Running unprivileged in a container, so no setuid away from root and no
  # chroot — the container is the sandbox.
  username: ""
  chroot: ""
  directory: "/etc/unbound"
  logfile: ""
  tls-cert-bundle: "/etc/unbound/roots.pem"
forward-zone:
  name: "."
  forward-tls-upstream: yes
  forward-addr: 1.1.1.1@853#cloudflare-dns.com
  forward-addr: 1.0.0.1@853#cloudflare-dns.com
`;
  const config = new k8s.core.v1.ConfigMap(
    "unbound-config",
    {
      metadata: { name: "unbound", namespace },
      data: { "unbound.conf": conf, "roots.pem": UPSTREAM_ROOTS },
    },
    { provider },
  );

  // The gateway's comes before the others', which wait for it.
  let first: pulumi.Resource | undefined;
  for (const { node, keyPrefix } of entries) {
    const app = `${keyPrefix}unbound`;
    const daemonSet = new k8s.apps.v1.DaemonSet(
      app,
      {
        metadata: { name: app, namespace },
        spec: {
          selector: { matchLabels: { app } },
          // A new pod must stay up this long before the next entry is touched, so a
          // config it exits on stops at one.
          minReadySeconds: 10,
          // The DaemonSet default, spelled out because it is load-bearing: only
          // one process can hold the host's :53, so the old pod must be deleted
          // before the replacement is created (maxSurge 0). A surging update
          // deadlocks exactly as Traefik's hostPort did.
          updateStrategy: {
            type: "RollingUpdate",
            rollingUpdate: { maxUnavailable: 1, maxSurge: 0 },
          },
          template: {
            metadata: {
              labels: { app },
              // subPath mounts never see a ConfigMap update, so a changed config
              // or root set reaches unbound only through a restart.
              annotations: {
                "jaritanet/config": sha256hex(
                  pulumi.output(conf + UPSTREAM_ROOTS),
                ).apply((h) => h.slice(0, 16)),
              },
            },
            spec: {
              // See above: 127.0.0.1 has to mean the *host's* loopback.
              hostNetwork: true,
              // The host's resolver is this pod, so asking the cluster for DNS
              // while providing it would be circular.
              dnsPolicy: "Default",
              automountServiceAccountToken: false,
              // The cache belongs to whichever node terminates tunnels, since
              // that is where 127.0.0.1:53 is dialled from. Same label as the
              // transports, so a node either serves an entry or does not.
              ...entryNodeScheduling(entry, node),
              containers: [
                {
                  name: "unbound",
                  image: VERSIONS.unbound,
                  args: ["-d", "-c", "/etc/unbound/unbound.conf"],
                  // 320Mi, not 192Mi: the config above declares 64m of msg cache
                  // and 128m of rrset cache, so 192Mi was the cache size exactly,
                  // with nothing left for the process holding it. Every client's
                  // DNS goes through this, and an OOM here reads as the whole
                  // tunnel being broken.
                  //
                  // A request rather than a CPU limit, as everywhere else here:
                  // throttling the resolver adds latency to the first packet of
                  // every connection, which is the most visible millisecond in
                  // the system. 50m is a floor for work that is mostly a cache
                  // hit.
                  resources: {
                    requests: { cpu: "50m", memory: "32Mi" },
                    limits: { memory: "1Gi" },
                  },
                  volumeMounts: [
                    {
                      name: "config",
                      mountPath: "/etc/unbound/unbound.conf",
                      subPath: "unbound.conf",
                      readOnly: true,
                    },
                    {
                      name: "config",
                      mountPath: "/etc/unbound/roots.pem",
                      subPath: "roots.pem",
                      readOnly: true,
                    },
                  ],
                  securityContext: {
                    allowPrivilegeEscalation: false,
                    seccompProfile: { type: "RuntimeDefault" },
                    capabilities: {
                      drop: ["ALL"],
                      // :53 is privileged, and this is the whole reason a blanket
                      // drop cannot be applied to anything that binds a low port.
                      add: ["NET_BIND_SERVICE"],
                    },
                  },
                },
              ],
              volumes: [
                { name: "config", configMap: { name: config.metadata.name } },
              ],
            },
          },
        },
      },
      { provider, dependsOn: first ? [...dependsOn, first] : dependsOn },
    );
    first ??= daemonSet;
  }
}
