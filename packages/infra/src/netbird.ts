import { POD_CIDR } from "@jaritanet/hetzner";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import { stringify } from "yaml";
import { VERSIONS } from "./versions.ts";

// Hysteria owns UDP 3478, including on the gateway.
export const STUN_PORT = 3479;
const backend = 8081;

// The server starts as a native sidecar. The dashboard and Service endpoints
// stay unavailable until the embedded IdP has an owner, including after a rebuild.
export const setupOwner = `
api=http://127.0.0.1:${backend}/api
status() {
  result=$(curl -fsS --max-time 10 "$api/instance") || return 1
  printf '%s' "$result" | tr -d '[:space:]'
}
case "$(status)" in
  '{"setup_required":true}')
    curl -fsS --max-time 30 --json @/setup/owner.json "$api/setup" -o /dev/null
    ;;
  '{"setup_required":false}') exit 0 ;;
  *) exit 1 ;;
esac
test "$(status)" = '{"setup_required":false}'
`;

export function createNetbird(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  gateway: string,
  host: string,
  traefik: pulumi.Resource,
) {
  const name = "netbird";
  const labels = { app: name };
  const metadata = { name, namespace };
  const url = `https://${host}`;
  const issuer = `${url}/oauth2`;
  const owner = new random.RandomPassword("netbird-owner", {
    length: 40,
    special: false,
    minLower: 1,
    minUpper: 1,
    minNumeric: 1,
  });
  const config = pulumi
    .all({
      authSecret: new random.RandomBytes("netbird-relay", { length: 32 })
        .base64,
      encryptionKey: new random.RandomBytes("netbird-store", { length: 32 })
        .base64,
      sessionCookieEncryptionKey: new random.RandomBytes("netbird-cookie", {
        length: 16,
      }).hex,
    })
    .apply(({ authSecret, encryptionKey, sessionCookieEncryptionKey }) =>
      stringify({
        server: {
          listenAddress: `:${backend}`,
          exposedAddress: `${url}:443`,
          stunPorts: [STUN_PORT],
          metricsPort: 9090,
          healthcheckAddress: ":9000",
          logLevel: "info",
          logFile: "console",
          authSecret,
          dataDir: "/var/lib/netbird",
          auth: {
            issuer,
            signKeyRefreshEnabled: true,
            sessionCookieEncryptionKey,
            dashboardRedirectURIs: [`${url}/nb-auth`, `${url}/nb-silent-auth`],
            cliRedirectURIs: ["http://localhost:53000/"],
          },
          reverseProxy: { trustedHTTPProxies: [POD_CIDR] },
          store: { engine: "sqlite", encryptionKey },
        },
      }),
    );
  const secret = new k8s.core.v1.Secret(
    name,
    {
      metadata,
      stringData: {
        "config.yaml": pulumi.secret(config),
        "owner.json": pulumi.secret(
          owner.result.apply((password) =>
            JSON.stringify({ email: "jc@blit.cc", password }),
          ),
        ),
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
            ports: [{ port: 80 }, { port: backend }],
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
    AUTH_AUTHORITY: issuer,
    USE_AUTH0: "false",
    AUTH_SUPPORTED_SCOPES: "openid profile email groups",
    AUTH_REDIRECT_URI: "/nb-auth",
    AUTH_SILENT_REDIRECT_URI: "/nb-silent-auth",
    NGINX_SSL_PORT: "443",
    LETSENCRYPT_DOMAIN: "none",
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
            automountServiceAccountToken: false,
            initContainers: [
              {
                name: "server",
                image: VERSIONS.netbird,
                restartPolicy: "Always",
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
                resources: { requests: { cpu: "100m", memory: "256Mi" } },
                volumeMounts: [
                  { name: "config", mountPath: "/etc/netbird", readOnly: true },
                  { name: "state", mountPath: "/var/lib/netbird" },
                ],
              },
              {
                name: "owner",
                image: "docker.io/curlimages/curl:8.17.0",
                command: ["/bin/sh", "-ec", setupOwner],
                volumeMounts: [
                  { name: "setup", mountPath: "/setup", readOnly: true },
                ],
              },
            ],
            containers: [
              {
                name: "dashboard",
                image: VERSIONS.netbirdDashboard,
                env: Object.entries(dashboardEnv).map(([name, value]) => ({
                  name,
                  value,
                })),
                readinessProbe: { httpGet: { path: "/", port: 80 } },
                resources: { requests: { cpu: "25m", memory: "32Mi" } },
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
              {
                name: "setup",
                secret: {
                  secretName: secret.metadata.name,
                  items: [{ key: "owner.json", path: "owner.json" }],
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
      metadata,
      spec: {
        selector: labels,
        ports: [
          { name: "dashboard", port: 80 },
          { name: "server", port: backend },
        ],
      },
    },
    { provider, dependsOn: [deployment] },
  );
  const match = `Host(\`${host}\`)`;
  new k8s.apiextensions.CustomResource(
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
              " && (PathPrefix(`/management.ManagementService/`) || PathPrefix(`/signalexchange.SignalExchange/`))",
            services: [{ name, port: backend, scheme: "h2c" }],
          },
          {
            kind: "Rule",
            match:
              match +
              " && (PathPrefix(`/api/`) || PathPrefix(`/oauth2`) || PathPrefix(`/relay`) || PathPrefix(`/ws-proxy/`)) && !PathPrefix(`/api/setup`)",
            services: [{ name, port: backend }],
          },
          { kind: "Rule", match, services: [{ name, port: 80 }] },
        ],
      },
    },
    { provider, dependsOn: [traefik, service] },
  );
  return pulumi.secret(owner.result);
}
