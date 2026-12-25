import { nodeByName } from "@jaritanet/k8s";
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
export const UID = 8081;
export const STATE_PATH = "/var/lib/jaritanet/netbird";
/** Floats, as the metrics package's init containers do: a few lines of shell. */
export const BUSYBOX = "docker.io/library/busybox:1.38";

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
      disableAnonymousMetrics: true,
      // While on, every start asks pkgs.netbird.io for the current databases and
      // exits if it cannot. Off, only a start without databases does.
      disableGeoliteUpdate: true,
      auth: {
        issuer,
        owner: { email: username, password: credentials.NETBIRD_OWNER_HASH },
        sessionCookieEncryptionKey: credentials.NETBIRD_COOKIE_KEY,
        signKeyRefreshEnabled: true,
        dashboardRedirectURIs: [`${url}/nb-auth`, `${url}/nb-silent-auth`],
        cliRedirectURIs: ["http://localhost:53000/"],
      },
      // Traefik, whose pod address changes; the ingress policy admits no other
      // pod. NetBird takes forwarded addresses from anyone while `trustedPeers`
      // is empty.
      reverseProxy: {
        trustedHTTPProxies: [POD_CIDR],
        trustedPeers: [POD_CIDR],
      },
      store: { engine: "sqlite", encryptionKey: credentials.NETBIRD_STORE_KEY },
    },
  };
}

/** HTTPS and DNS on the public internet, and nothing inside the cluster. */
export const publicEgress = [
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
    ports: [
      { protocol: "TCP", port: 443 },
      { protocol: "UDP", port: 53 },
      { protocol: "TCP", port: 53 },
    ],
  },
];

/** Which store key a state directory needs, without revealing the key. */
export const storeId = (credentials: z.infer<typeof NetbirdCredentials>) =>
  createHash("sha256").update(credentials.NETBIRD_STORE_KEY).digest("hex");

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
  // Pulumi replaces a Secret whose contents change. Named by Pulumi, the new one
  // exists before the Deployment moves to it; under a fixed name the old one
  // would have to go first, and the Deployment with it.
  const secret = new k8s.core.v1.Secret(
    "netbird-config",
    {
      metadata: { namespace },
      stringData: {
        "config.yaml": pulumi.secret(JSON.stringify(config)),
        "store-id": storeId(credentials),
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
        policyTypes: ["Ingress", "Egress"],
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
        // The server checks for releases over HTTPS, fetches its geolocation
        // databases when it has none, and resolves names at the gateway kubelet's public
        // resolvers. The dashboard dials nothing.
        // Cilium matches no node or pod by address, so this does not reach the
        // server's own public name; it reads its signing keys in process.
        egress: publicEgress,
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
          metadata: { labels },
          spec: {
            affinity: nodeByName(gateway),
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
                  `chmod 700 ${state.mountPath} && find ${state.mountPath} ! -user ${UID} -exec chown ${UID}:${UID} {} +`,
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
                  path: STATE_PATH,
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
  // Every path of the identity provider, since a password can be tried at more
  // than one of them. A sign-in is about fifteen requests, and the busiest
  // client, one polling for a device code, sends twelve a minute. Keyed on the
  // address Xray's PROXY header carries, an IPv6 caller by its /64.
  const signInLimit = new k8s.apiextensions.CustomResource(
    "netbird-sign-in-rate",
    {
      apiVersion: "traefik.io/v1alpha1",
      kind: "Middleware",
      metadata: { name: "netbird-sign-in-rate", namespace },
      spec: {
        rateLimit: {
          average: 30,
          period: "1m",
          burst: 60,
          sourceCriterion: { ipStrategy: { ipv6Subnet: 64 } },
        },
      },
    },
    { provider, dependsOn: [traefik] },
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
            match: match + " && PathPrefix(`/oauth2`)",
            middlewares: [{ name: signInLimit.metadata.name }],
            services: [{ name, port: backend }],
          },
          {
            kind: "Rule",
            match:
              match +
              " && (PathPrefix(`/api/`) || PathPrefix(`/relay`) || PathPrefix(`/ws-proxy/`)) && " +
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
