import { sha256hex } from "@jaritanet/k8s";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import type * as z from "zod";
import type { EntrySiteConfSchema } from "./entry-site.schemas.ts";
import { VERSIONS } from "./versions.ts";

/** Where the site answers TLS on its node: what REALITY's `dest` names. */
export const ENTRY_SITE_DEST = "127.0.0.1:8443";

/** The names a site answers for: its own, and that under `www`. */
export const siteHostnames = (hostname: string) => [
  hostname,
  `www.${hostname}`,
];

/** Traefik's routing for a site, as its file provider reads it. */
export function entrySiteRouting({
  hostname,
  redirect,
}: z.infer<typeof EntrySiteConfSchema>) {
  const names = siteHostnames(hostname);
  const rule = names.map((name) => `Host(\`${name}\`)`).join(" || ");
  const domain = { main: names[0], sans: names.slice(1) };
  return {
    http: {
      routers: {
        insecure: {
          entryPoints: ["web"],
          rule,
          middlewares: ["https"],
          service: "noop@internal",
        },
        site: {
          entryPoints: ["websecure"],
          rule,
          middlewares: ["redirect"],
          service: "noop@internal",
          tls: { certResolver: "letsencrypt", domains: [domain] },
        },
      },
      middlewares: {
        https: { redirectScheme: { scheme: "https", permanent: true } },
        // Temporary, so that a browser asks again and the target can change.
        redirect: { redirectRegex: { regex: ".*", replacement: redirect } },
      },
    },
    // Any other name gets the site's certificate too, as a server with one
    // site answers, and not Traefik's self-signed default.
    tls: {
      stores: {
        default: { defaultGeneratedCert: { resolver: "letsencrypt", domain } },
      },
    },
  };
}

/**
 * The website of an entry node outside the gateway: a name of the node's own,
 * with a certificate for it, for REALITY to present and relay strangers to.
 *
 * A Traefik of the node's own rather than a route through the gateway's, since
 * the node is there for when the gateway cannot be reached. Its certificate
 * comes by the HTTP-01 challenge on port 80, so no Cloudflare token is kept on
 * a rented box, and it is in place before REALITY depends on it. Port 80
 * otherwise sends browsers to https.
 *
 * On the host network, like Xray, for the two loopbacks to be the same one.
 * TLS listens on loopback alone and takes the visitor's address from the PROXY
 * header Xray sends. The certificate is kept on the node: without it every new
 * pod would ask for another, and Let's Encrypt allows five a week.
 *
 * A DaemonSet though it runs on one node: a k3s upgrade drains every other kind
 * of pod, and Xray, which stays, could complete no handshake without its `dest`.
 */
export function createEntrySite(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  node: string,
  site: z.infer<typeof EntrySiteConfSchema>,
  opts: { acmeEmail: string; reservedTaint: string },
  dependsOn: pulumi.Resource[] = [],
) {
  const name = `${node}-site`;
  const routing = JSON.stringify(entrySiteRouting(site), null, 2);

  const config = new k8s.core.v1.ConfigMap(
    `${name}-config`,
    {
      metadata: { name, namespace },
      data: { "site.yaml": routing },
    },
    { provider },
  );

  const [address, port] = ENTRY_SITE_DEST.split(":");
  const labels = { app: name };
  return new k8s.apps.v1.DaemonSet(
    name,
    {
      metadata: { name, namespace },
      spec: {
        selector: { matchLabels: labels },
        // The ports are the host's, so the old pod has to go first.
        updateStrategy: {
          type: "RollingUpdate",
          rollingUpdate: { maxUnavailable: 1, maxSurge: 0 },
        },
        template: {
          metadata: {
            annotations: {
              "jaritanet/config-hash": sha256hex(pulumi.output(routing)),
            },
            labels,
          },
          spec: {
            hostNetwork: true,
            dnsPolicy: "Default",
            automountServiceAccountToken: false,
            nodeSelector: { "kubernetes.io/hostname": node },
            tolerations: [
              {
                key: opts.reservedTaint,
                operator: "Exists",
                effect: "NoSchedule",
              },
            ],
            containers: [
              {
                name: "traefik",
                image: VERSIONS.traefik,
                args: [
                  "--global.checknewversion=false",
                  "--global.sendanonymoususage=false",
                  "--entrypoints.web.address=:80",
                  `--entrypoints.websecure.address=${ENTRY_SITE_DEST}`,
                  `--entrypoints.websecure.proxyprotocol.trustedips=${address}/32`,
                  "--providers.file.filename=/etc/traefik/site.yaml",
                  `--certificatesresolvers.letsencrypt.acme.email=${opts.acmeEmail}`,
                  "--certificatesresolvers.letsencrypt.acme.storage=/data/acme.json",
                  "--certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web",
                ],
                // The kubelet probes from the host, which is where loopback is.
                readinessProbe: {
                  tcpSocket: { host: address, port: Number(port) },
                },
                volumeMounts: [
                  { name: "config", mountPath: "/etc/traefik", readOnly: true },
                  { name: "data", mountPath: "/data" },
                ],
                // Every stranger's connection to the node's REALITY ports is
                // relayed here, and Xray completes no handshake without it, so
                // the limit leaves room for a flood of them.
                resources: {
                  requests: { cpu: "10m", memory: "64Mi" },
                  limits: { memory: "512Mi" },
                },
                // Root with one capability: port 80 is the host's, and a file
                // capability on the binary is what a non-root user would need.
                securityContext: {
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  seccompProfile: { type: "RuntimeDefault" },
                  capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE"] },
                },
              },
            ],
            volumes: [
              { name: "config", configMap: { name } },
              {
                name: "data",
                hostPath: {
                  path: "/var/lib/jaritanet/entry-site",
                  type: "DirectoryOrCreate",
                },
              },
            ],
          },
        },
      },
    },
    { dependsOn: [config, ...dependsOn], provider },
  );
}
