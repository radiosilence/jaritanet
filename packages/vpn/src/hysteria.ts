import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import * as tls from "@pulumi/tls";
import type * as z from "zod";
import type { HysteriaConfSchema } from "./hysteria.schemas.ts";
import type { VpnUser } from "./users.ts";
import { type Hosts, hysteriaAcl } from "./destinations.ts";
import { sha256hex } from "@jaritanet/k8s";
import { VERSIONS } from "./versions.ts";
import {
  type EntryKeys,
  entryNodeScheduling,
  type EntryPlacement,
} from "./placement.ts";

/**
 * Hysteria2 (QUIC/UDP), in the cluster on the node it fronts.
 *
 * Same transport as the systemd units in hysteria-systemd.ts, with the same
 * split: admin-only `userpass` auth (a guest has no hy2 credential at all,
 * which is what makes the guest mesh block in xray enforceable) and a
 * server-wide Salamander obfs password. What changes is where the secrets come
 * from — Pulumi mints the passwords and the self-signed cert, rather than
 * openssl on the box, so nothing has to be read back over SSH.
 *
 * Each entry node has a DaemonSet and a Secret of its own, holding its own
 * passwords, obfs password and certificate; see xray.ts.
 *
 * One container per port rather than one pod per port. Hysteria takes a single
 * `listen`, so each port needs its own process; sharing a pod means one
 * `hostNetwork` namespace, one config Secret and one restart when credentials
 * rotate. Why several ports at all is in HysteriaConfSchema: no single UDP port
 * survives every network, so the client urltests all of them.
 *
 * The cert is self-signed and pinned: every profile carries it as the only
 * certificate its hy2 outbounds accept, so no public CA can vouch for an
 * impostor and the obfs password, which every admin holds, is not enough to sit
 * in the middle and collect the others' passwords.
 *
 * On offload and crypto: QUIC's fast paths here are UDP GSO/GRO (`UDP_SEGMENT`
 * / `UDP_GRO` via setsockopt) and `sendmmsg`/`recvmmsg`, all of which the
 * default seccomp profile permits, and the image starts and serves clean under
 * `RuntimeDefault` with host networking.
 * AES-NI and AVX2 are CPU instructions chosen by Go at runtime, so seccomp,
 * which filters syscalls, cannot affect them either.
 *
 * The one thing a container genuinely cannot fix for itself is the UDP receive
 * buffer: quic-go asks for several megabytes and the kernel silently caps it at
 * `net.core.rmem_max`, which Ubuntu ships at 208KB. It surfaces as quic-go's
 * "failed to sufficiently increase receive buffer size" on the connection path,
 * not at start-up, so a healthy-looking daemon can already be dropping
 * datagrams. `hostNetwork` means the node's value is the one in force — see
 * createNetworkTuning, which raises it to hysteria's documented 16MB.
 */
export function createHysteria(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  hysteria: z.infer<typeof HysteriaConfSchema>,
  entries: EntryKeys[],
  users: VpnUser[],
  entry: EntryPlacement,
  hosts: Hosts,
  // Changing this reissues the passwords, not the TLS key; see
  // credentialRotation.
  rotation: string,
  dependsOn: pulumi.Resource[] = [],
) {
  const keepers = { rotation };

  const admins = users.filter((u) => u.role === "admin");
  const createKeys = (prefix: string) => {
    const passwords: Record<string, pulumi.Output<string>> = {};
    for (const a of admins) {
      passwords[a.name] = new random.RandomPassword(
        `${prefix}hysteria-auth-${a.name}`,
        { keepers, length: 32, special: false },
      ).result;
    }

    const obfsPassword = new random.RandomPassword(`${prefix}hysteria-obfs`, {
      keepers,
      length: 32,
      special: false,
    }).result;

    const key = new tls.PrivateKey(`${prefix}hysteria-key`, {
      algorithm: "ECDSA",
      ecdsaCurve: "P256",
    });
    const cert = new tls.SelfSignedCert(`${prefix}hysteria-cert`, {
      privateKeyPem: key.privateKeyPem,
      allowedUses: ["digital_signature", "key_encipherment", "server_auth"],
      dnsNames: [hysteria.sni],
      subject: { commonName: hysteria.sni },
      validityPeriodHours: 24 * 365 * 10,
    });

    return {
      certificate: cert.certPem,
      obfsPassword,
      passwords,
      privateKey: key.privateKeyPem,
    };
  };
  const keys = Object.fromEntries(
    entries.map(({ node, keyPrefix }) => [node, createKeys(keyPrefix)]),
  );

  const ports = [hysteria.port, ...hysteria.altPorts];

  // JSON, which YAML reads as a list.
  const acl = pulumi
    .all(hosts.addresses)
    .apply((addresses) =>
      JSON.stringify(hysteriaAcl(addresses, hosts.tcp, hosts.udp)),
    );

  let first: pulumi.Resource | undefined;
  for (const { node, keyPrefix } of entries) {
    const k = keys[node];
    const files: Record<string, pulumi.Input<string>> = {};
    // YAML userpass block: "    <name>: <password>" per admin.
    const userpassBlock = pulumi
      .all(admins.map((a) => k.passwords[a.name]))
      .apply((pws) =>
        admins.map((a, i) => `    ${a.name}: ${pws[i]}`).join("\n"),
      );
    files["cert.pem"] = k.certificate;
    files["key.pem"] = k.privateKey;
    for (const port of ports) {
      files[`config-${port}.yaml`] = pulumi.interpolate`listen: :${port}
tls:
  cert: /etc/hysteria/cert.pem
  key: /etc/hysteria/key.pem
quic:
  maxIdleTimeout: 60s
obfs:
  type: salamander
  salamander:
    password: ${k.obfsPassword}
auth:
  type: userpass
  userpass:
${userpassBlock}
acl:
  inline: ${acl}
`;
    }

    // Named by Pulumi so that the DaemonSet rolls; see xray.ts.
    const secret = new k8s.core.v1.Secret(
      `${keyPrefix}hysteria-config`,
      {
        metadata: { namespace },
        stringData: files,
      },
      { provider },
    );

    const app = `${keyPrefix}hysteria`;
    const daemonSet = new k8s.apps.v1.DaemonSet(
      app,
      {
        metadata: { name: app, namespace },
        spec: {
          selector: { matchLabels: { app } },
          // A new pod must stay up this long before the next entry is touched, so
          // a config it exits on stops at one.
          minReadySeconds: 10,
          // The DaemonSet default, spelled out because it is load-bearing: host
          // UDP ports are exclusive, so the old pod must be deleted before the
          // replacement is created (maxSurge 0) or the new one never binds.
          updateStrategy: {
            type: "RollingUpdate",
            rollingUpdate: { maxUnavailable: 1, maxSurge: 0 },
          },
          template: {
            metadata: {
              labels: { app },
              // Hysteria reads its config and cert once at exec, so a rotated
              // password or a reissued cert in the Secret would otherwise never
              // reach the running process — and a pinned cert the server is not
              // serving fails every client.
              annotations: {
                "jaritanet/config": sha256hex(
                  pulumi.all(files).apply((f) => JSON.stringify(f)),
                ).apply((h) => h.slice(0, 16)),
              },
            },
            spec: {
              // Real client source addresses, and the host's own UDP ports.
              hostNetwork: true,
              // The node's resolver (k3s's `--resolv-conf`), not the cluster's:
              // client destinations resolve where the traffic leaves.
              dnsPolicy: "Default",
              automountServiceAccountToken: false,
              // Entries are chosen per node, not per cluster: `lady` is a node
              // and must not answer :443 by virtue of being one.
              ...entryNodeScheduling(entry, node),
              containers: ports.map((port) => ({
                name: `hysteria-${port}`,
                image: VERSIONS.hysteria,
                args: ["server", "-c", `/etc/hysteria/config-${port}.yaml`],
                // A CPU request and no CPU limit: a limit means CFS throttling,
                // which on a QUIC transport is periodic latency spikes and
                // stalled transfers, not a graceful slowdown. The request is a
                // floor under contention, and with no limit each container still
                // bursts into whatever the box has spare.
                //
                // The floor differs by port on purpose. Exactly one of these
                // carries a given client's traffic — whichever its network lets
                // through — so :443 gets the daily-driver share and the
                // alternates, idle unless 443 is blocked, get enough to be
                // schedulable. Being idle is not the same as being unimportant:
                // when 3478 is the port that works it bursts freely, it just does
                // not reserve capacity for the case that never comes.
                //
                // Memory is requested at the measured working set and limited
                // at 1Gi: QUIC buffers scale with concurrent streams, and rathole
                // was OOMKilled at 64Mi doing strictly less.
                resources:
                  port < 1024
                    ? // The primary port carries the daily-driver traffic; the
                      // alt ports exist so a blocked 443 has somewhere to fall
                      // back to and normally carry nothing. QUIC buffers scale
                      // with concurrent streams, hence the memory. No CPU limit,
                      // for the reason in xray.ts.
                      {
                        requests: { cpu: "750m", memory: "32Mi" },
                        limits: { memory: "1Gi" },
                      }
                    : {
                        requests: { cpu: "100m", memory: "32Mi" },
                        limits: { memory: "1Gi" },
                      },
                volumeMounts: [
                  {
                    name: "config",
                    mountPath: "/etc/hysteria",
                    readOnly: true,
                  },
                ],
                // Nobody, for every port. The binary carries
                // cap_net_bind_service as a file capability with the effective
                // bit (apps/hysteria), and exec refuses such a binary unless the
                // capability is in the bounding set, so every container adds it,
                // the alternates included, though only :443 uses it. Kubernetes
                // grants an added capability to uid 0 alone, and a hostNetwork
                // pod cannot lower `ip_unprivileged_port_start`, which is why the
                // capability lives on the file. containerd keeps it under
                // no_new_privs, so privilege escalation stays off.
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: 65534,
                  runAsGroup: 65534,
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  seccompProfile: { type: "RuntimeDefault" },
                  capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE"] },
                },
              })),
              volumes: [
                {
                  name: "config",
                  secret: { secretName: secret.metadata.name },
                },
              ],
            },
          },
        },
      },
      { provider, dependsOn: first ? [...dependsOn, first] : dependsOn },
    );
    first ??= daemonSet;
  }

  return keys;
}
