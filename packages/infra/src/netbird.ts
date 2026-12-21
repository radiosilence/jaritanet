import { POD_CIDR } from "@jaritanet/hetzner";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { createHash } from "node:crypto";
import * as z from "zod";
import { VERSIONS } from "./versions.ts";

// Hysteria owns UDP 3478, including on the gateway.
export const STUN_PORT = 3479;
const backend = 8081;
const dashboard = 8080;
/** Owns the server's state on the gateway, and nothing else does. */
const UID = 8081;
/** Floats, as the metrics package's init containers do: one `chown`. */
const BUSYBOX = "docker.io/library/busybox:1.38";

const serverKey = z
  .base64()
  .refine((value) => Buffer.from(value, "base64").length === 32);
export const NetbirdCredentials = z.object({
  NETBIRD_RELAY_SECRET: serverKey,
  NETBIRD_COOKIE_KEY: z.string().regex(/^[a-f0-9]{32}$/),
  NETBIRD_STORE_KEY: serverKey,
  NETBIRD_OWNER_HASH: z.string().regex(/^\$2[aby]\$12\$[./A-Za-z0-9]{53}$/),
});
const state = { name: "state", mountPath: "/var/lib/netbird" };
export const ownerGuard = "!Path(`/api/setup`) && !PathPrefix(`/api/setup/`)";

const username = "jc@blit.cc";
export function serverConfig(
  url: string,
  credentials: z.infer<typeof NetbirdCredentials>,
) {
  const issuer = `${url}/oauth2`;
  return {
    server: {
      authSecret: credentials.NETBIRD_RELAY_SECRET,
      listenAddress: `:${backend}`,
      exposedAddress: `${url}:443`,
      stunPorts: [STUN_PORT],
      metricsPort: 9090,
      healthcheckAddress: ":9000",
      logLevel: "info",
      logFile: "console",
      dataDir: "/var/lib/netbird",
      auth: {
        issuer,
        owner: { email: username, password: credentials.NETBIRD_OWNER_HASH },
        sessionCookieEncryptionKey: credentials.NETBIRD_COOKIE_KEY,
        signKeyRefreshEnabled: true,
        dashboardRedirectURIs: [`${url}/nb-auth`, `${url}/nb-silent-auth`],
        cliRedirectURIs: ["http://localhost:53000/"],
      },
      reverseProxy: { trustedHTTPProxies: [POD_CIDR] },
      store: { engine: "sqlite", encryptionKey: credentials.NETBIRD_STORE_KEY },
    },
  };
}

export function createNetbird(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  gateway: string,
  host: string,
  traefik: pulumi.Resource,
  credentials: z.infer<typeof NetbirdCredentials>,
) {
  const name = "netbird";
  const labels = { app: name };
  const metadata = { name, namespace };
  const url = `https://${host}`;
  const config = serverConfig(url, credentials);
  const secret = new k8s.core.v1.Secret(
    name,
    {
      metadata,
      stringData: {
        "config.yaml": pulumi.secret(JSON.stringify(config)),
        "store-id": createHash("sha256")
          .update(credentials.NETBIRD_STORE_KEY)
          .digest("hex"),
      },
    },
    { provider },
  );
  const policy = new k8s.networking.v1.NetworkPolicy(
    name,
    {
      metadata,
      spec: {
        podSelector: { matchLabels: labels },
        policyTypes: ["Ingress"],
        ingress: [
          {
            from: [
              {
                podSelector: {
                  matchLabels: { "app.kubernetes.io/name": "traefik" },
                },
              },
            ],
            ports: [{ port: dashboard }, { port: backend }],
          },
          { ports: [{ protocol: "UDP", port: STUN_PORT }] },
        ],
      },
    },
    { provider },
  );
  const dashboardEnv = {
    NETBIRD_MGMT_API_ENDPOINT: url,
    NETBIRD_MGMT_GRPC_API_ENDPOINT: url,
    AUTH_AUDIENCE: "netbird-dashboard",
    AUTH_CLIENT_ID: "netbird-dashboard",
    AUTH_CLIENT_SECRET: "",
    AUTH_AUTHORITY: config.server.auth.issuer,
    USE_AUTH0: "false",
    AUTH_SUPPORTED_SCOPES: "openid profile email groups",
    AUTH_REDIRECT_URI: "/nb-auth",
    AUTH_SILENT_REDIRECT_URI: "/nb-silent-auth",
  };
  const probe = { httpGet: { path: "/api/instance", port: backend } };
  const deployment = new k8s.apps.v1.Deployment(
    name,
    {
      metadata,
      spec: {
        replicas: 1,
        strategy: { type: "Recreate" },
        selector: { matchLabels: labels },
        template: {
          metadata: {
            labels,
            annotations: {
              "jaritanet.radiosilence.dev/config-version":
                secret.metadata.resourceVersion,
            },
          },
          spec: {
            nodeSelector: { "kubernetes.io/hostname": gateway },
            // Use the gateway kubelet resolvers before remote pods are reachable.
            dnsPolicy: "Default",
            automountServiceAccountToken: false,
            // The state was written by a root server, and a restored backup is
            // extracted by root. kubelet does not apply fsGroup to a hostPath
            // volume, so the handover is a chown.
            initContainers: [
              {
                name: "fix-ownership",
                image: BUSYBOX,
                command: [
                  "sh",
                  "-c",
                  `find ${state.mountPath} ! -user ${UID} -exec chown ${UID}:${UID} {} +`,
                ],
                securityContext: {
                  runAsUser: 0,
                  allowPrivilegeEscalation: false,
                },
                volumeMounts: [state],
              },
            ],
            containers: [
              {
                name: "server",
                image: VERSIONS.netbird,
                args: ["--config", "/etc/netbird/config.yaml"],
                ports: [
                  {
                    containerPort: STUN_PORT,
                    hostPort: STUN_PORT,
                    protocol: "UDP",
                  },
                ],
                startupProbe: {
                  ...probe,
                  periodSeconds: 3,
                  failureThreshold: 40,
                },
                readinessProbe: probe,
                // Every peer depends on it, so the request covers its largest
                // working set rather than its typical one.
                resources: {
                  requests: { cpu: "10m", memory: "96Mi" },
                  limits: { memory: "1Gi" },
                },
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: UID,
                  runAsGroup: UID,
                  allowPrivilegeEscalation: false,
                  capabilities: { drop: ["ALL"] },
                },
                volumeMounts: [
                  state,
                  { name: "config", mountPath: "/etc/netbird", readOnly: true },
                ],
              },
              {
                name: "dashboard",
                image: VERSIONS.netbirdDashboard,
                env: Object.entries(dashboardEnv).map(([key, value]) => ({
                  name: key,
                  value,
                })),
                readinessProbe: { httpGet: { path: "/", port: dashboard } },
                resources: {
                  requests: { cpu: "10m", memory: "32Mi" },
                  limits: { memory: "1Gi" },
                },
                // The image's own user. Its files are writable by group 0,
                // which is how it fills in its configuration at start.
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: 10001,
                  runAsGroup: 0,
                  allowPrivilegeEscalation: false,
                  capabilities: { drop: ["ALL"] },
                },
              },
            ],
            volumes: [
              {
                name: "state",
                hostPath: {
                  path: "/var/lib/jaritanet/netbird",
                  type: "DirectoryOrCreate",
                },
              },
              {
                name: "config",
                secret: {
                  secretName: secret.metadata.name,
                  items: [{ key: "config.yaml", path: "config.yaml" }],
                },
              },
            ],
          },
        },
      },
    },
    { provider, dependsOn: [policy] },
  );
  const service = new k8s.core.v1.Service(
    name,
    {
      metadata: {
        ...metadata,
        // How the Ingress below reaches the server. An IngressRoute names the
        // scheme itself and does not read this.
        annotations: {
          "traefik.ingress.kubernetes.io/service.serversscheme": "h2c",
        },
      },
      spec: {
        selector: labels,
        ports: [
          { name: "dashboard", port: 80, targetPort: dashboard },
          { name: "server", port: backend },
        ],
      },
    },
    { provider, dependsOn: [deployment] },
  );
  // The clients' gRPC streams, which stay open in both directions. Traefik's
  // entry point gives a request 60 seconds to finish arriving, which cuts every
  // such stream, so these two services alone have no limit. An Ingress because
  // an IngressRoute takes the setting only with newer CRDs than the cluster's,
  // which Helm installs once and never upgrades.
  const streams = new k8s.networking.v1.Ingress(
    "netbird-streams",
    {
      metadata: {
        name: "netbird-streams",
        namespace,
        annotations: {
          "traefik.ingress.kubernetes.io/router.entrypoints": "websecure",
          "traefik.ingress.kubernetes.io/router.tls.certresolver":
            "letsencrypt",
          "traefik.ingress.kubernetes.io/router.respondingtimeouts.readtimeout":
            "0s",
          // Pulumi would wait for a load balancer address, and there is none.
          "pulumi.com/skipAwait": "true",
        },
      },
      spec: {
        rules: [
          {
            host,
            http: {
              paths: [
                "/management.ManagementService/",
                "/signalexchange.SignalExchange/",
              ].map((path) => ({
                path,
                pathType: "Prefix",
                backend: { service: { name, port: { number: backend } } },
              })),
            },
          },
        ],
      },
    },
    { provider, dependsOn: [traefik, service] },
  );
  const match = `Host(\`${host}\`)`;
  // Last of the chain, so what waits for it waits for a server that answers.
  return new k8s.apiextensions.CustomResource(
    "netbird-ingress",
    {
      apiVersion: "traefik.io/v1alpha1",
      kind: "IngressRoute",
      metadata,
      spec: {
        entryPoints: ["websecure"],
        tls: { certResolver: "letsencrypt" },
        routes: [
          {
            kind: "Rule",
            match:
              match +
              " && (PathPrefix(`/api/`) || PathPrefix(`/oauth2`) || PathPrefix(`/relay`) || PathPrefix(`/ws-proxy/`)) && " +
              ownerGuard,
            services: [{ name, port: backend }],
          },
          { kind: "Rule", match, services: [{ name, port: 80 }] },
        ],
      },
    },
    { provider, dependsOn: [traefik, service, streams] },
  );
}
