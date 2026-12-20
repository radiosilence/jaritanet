import { POD_CIDR } from "@jaritanet/hetzner";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as command from "@pulumi/command";
import { fileURLToPath } from "node:url";
import * as z from "zod";
import { VERSIONS } from "./versions.ts";
import { NetbirdAccountSettings, NetbirdProvider } from "./netbird-provider.ts";

// Hysteria owns UDP 3478, including on the gateway.
export const STUN_PORT = 3479;
const backend = 8081;

const serverKey = z
  .base64()
  .refine((value) => Buffer.from(value, "base64").length === 32);
export const NetbirdCredentials = z.object({
  NETBIRD_RELAY_SECRET: serverKey,
  NETBIRD_COOKIE_KEY: z.string().regex(/^[a-f0-9]{32}$/),
  NETBIRD_STORE_KEY: serverKey,
  NETBIRD_OWNER_HASH: z.string().regex(/^\$2[aby]\$12\$[./A-Za-z0-9]{53}$/),
  NETBIRD_OWNER_PASSWORD: z.string().length(40),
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
    AUTH_AUTHORITY: config.server.auth.issuer,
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
                resources: { requests: { cpu: "100m", memory: "256Mi" } },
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
  const ingress = new k8s.apiextensions.CustomResource(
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
              " && (PathPrefix(`/api/`) || PathPrefix(`/oauth2`) || PathPrefix(`/relay`) || PathPrefix(`/ws-proxy/`)) && " +
              ownerGuard,
            services: [{ name, port: backend }],
          },
          { kind: "Rule", match, services: [{ name, port: 80 }] },
        ],
      },
    },
    { provider, dependsOn: [traefik, service] },
  );
  // Account settings live in management's database. Reconcile only after
  // ingress is available, so the gateway can always bootstrap independently.
  const script = fileURLToPath(
    new URL("./netbird-account.ts", import.meta.url),
  );
  const token = new command.local.Command(
    "netbird-provider-token",
    {
      create: "node " + JSON.stringify(script),
      update: "node " + JSON.stringify(script),
      environment: {
        NETBIRD_URL: url,
        NETBIRD_PASSWORD: pulumi.secret(credentials.NETBIRD_OWNER_PASSWORD),
      },
      logging: "none",
      addPreviousOutputInEnv: true,
      triggers: [
        new Date().toISOString().slice(0, 10),
        createHash("sha256").update(readFileSync(script)).digest("hex"),
      ],
    },
    { dependsOn: [ingress], additionalSecretOutputs: ["stdout", "stderr"] },
  );
  const netbird = new NetbirdProvider("netbird", url, token.stdout);
  new NetbirdAccountSettings("netbird-account", "nb.blit.cc", {
    provider: netbird,
  });
  return pulumi.secret({
    username,
    password: credentials.NETBIRD_OWNER_PASSWORD,
    apiToken: token.stdout,
    url,
  });
}
