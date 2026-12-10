import type { Deployed } from "@jaritanet/k8s";
import * as k8s from "@pulumi/kubernetes";
import type * as pulumi from "@pulumi/pulumi";
import { VERSIONS } from "./versions.ts";

const NAME = "ip";
const PORT = 8080;

/**
 * Answers a caller with its own address, and where that address is, as JSON.
 *
 * The address is the `X-Real-Ip` Traefik writes, which is only the caller's
 * because nothing else can reach the pod to write it: the NetworkPolicy admits
 * Traefik alone. A second ingress path would make the answer forgeable.
 *
 * The geolocation databases are DB-IP's, fetched by the process from
 * download.db-ip.com each month, so the pod's only egress is DNS and HTTPS to
 * the public internet. Held in memory: about 130MB, twice that for the moment
 * a new month is swapped in.
 *
 * Pinned to the VPS (`node`), since an address lookup that answers only while
 * the house has power is not much of one.
 */
export function createIp(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  opts: { hostname: string; node: string },
): Deployed {
  const options = { provider };
  const labels = { app: NAME };

  new k8s.apps.v1.Deployment(
    NAME,
    {
      metadata: { name: NAME, namespace, labels },
      spec: {
        replicas: 1,
        selector: { matchLabels: labels },
        template: {
          metadata: { labels },
          spec: {
            nodeSelector: { "kubernetes.io/hostname": opts.node },
            automountServiceAccountToken: false,
            containers: [
              {
                name: NAME,
                image: VERSIONS.ip,
                ports: [{ name: "http", containerPort: PORT }],
                // Ready at once: an address is answered before the databases
                // arrive, with every place field null until they do.
                readinessProbe: {
                  httpGet: { path: "/healthz", port: "http" },
                  periodSeconds: 10,
                },
                livenessProbe: {
                  httpGet: { path: "/healthz", port: "http" },
                  periodSeconds: 30,
                },
                resources: {
                  requests: { cpu: "10m", memory: "160Mi" },
                  limits: { memory: "1Gi" },
                },
                securityContext: {
                  allowPrivilegeEscalation: false,
                  seccompProfile: { type: "RuntimeDefault" },
                  // Listens on 8080, writes nothing to disk, shells out to
                  // nothing.
                  capabilities: { drop: ["ALL"] },
                  readOnlyRootFilesystem: true,
                  runAsNonRoot: true,
                },
              },
            ],
          },
        },
      },
    },
    options,
  );

  new k8s.core.v1.Service(
    `${NAME}-service`,
    {
      metadata: { name: `${NAME}-service`, namespace, labels },
      spec: {
        selector: labels,
        ports: [{ port: 80, protocol: "TCP", targetPort: PORT }],
      },
    },
    options,
  );

  new k8s.networking.v1.NetworkPolicy(
    `${NAME}-netpol`,
    {
      metadata: { name: NAME, namespace, labels },
      spec: {
        podSelector: { matchLabels: labels },
        policyTypes: ["Ingress", "Egress"],
        // Traefik only: it is what makes `X-Real-Ip` the caller's. Kubelet
        // probes need no rule, since Cilium admits the local host.
        ingress: [
          {
            from: [
              {
                podSelector: {
                  matchLabels: { "app.kubernetes.io/name": "traefik" },
                },
              },
            ],
            ports: [{ protocol: "TCP", port: PORT }],
          },
        ],
        egress: [
          {
            to: [
              {
                namespaceSelector: {
                  matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
                },
              },
            ],
            ports: [
              { protocol: "UDP", port: 53 },
              { protocol: "TCP", port: 53 },
            ],
          },
          // DB-IP's downloads: HTTPS to the public internet, nothing private.
          {
            to: [
              {
                ipBlock: {
                  cidr: "0.0.0.0/0",
                  except: [
                    "10.0.0.0/8",
                    "172.16.0.0/12",
                    "192.168.0.0/16",
                    "169.254.0.0/16",
                    "100.64.0.0/10",
                  ],
                },
              },
            ],
            ports: [{ protocol: "TCP", port: 443 }],
          },
        ],
      },
    },
    options,
  );

  return { routes: [{ service: NAME, hostname: opts.hostname }] };
}
