import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import type * as z from "zod";
import type { TraefikConfSchema } from "./ingress.schemas.ts";
import { sha256hex } from "@jaritanet/k8s";
import { VERSIONS } from "./versions.ts";

/**
 * Traefik as the ingress controller, terminating TLS and routing by hostname,
 * with built-in ACME (Let's Encrypt via DNS-01 against Cloudflare).
 *
 * It binds hostPort 8443 on the node, so traffic reaches it directly — the
 * cluster runs on the gateway, and a tunnel from a box to itself buys nothing.
 */
export function createIngress(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  traefik: z.infer<typeof TraefikConfSchema>,
  cloudflareApiToken: string,
  gateway: string,
) {
  // Cloudflare API token for Traefik's DNS-01 ACME solver
  const cfSecret = new k8s.core.v1.Secret(
    "cloudflare-api-token",
    {
      metadata: { name: "cloudflare-api-token", namespace },
      stringData: {
        "api-token": cloudflareApiToken,
      },
    },
    { provider },
  );

  // Traefik via Helm — ingress controller with built-in Let's Encrypt
  const traefikRelease = new k8s.helm.v3.Release(
    "traefik",
    {
      chart: "traefik",
      // Above the 300s default, so a cold cluster pulling every image for the
      // first time isn't cut off. A timeout here fails the whole update.
      timeout: 900,
      namespace,
      repositoryOpts: {
        repo: "https://traefik.github.io/charts",
      },
      values: {
        nodeSelector: { "kubernetes.io/hostname": gateway },
        ports: {
          web: {
            expose: { default: true },
            port: 8000,
            hostPort: 80,
          },
          websecure: {
            expose: { default: true },
            port: 8443,
            // 8443, not 443: xray owns :443 on this host and relays anything
            // that is not a VPN client to `dest` — which is this. Binding 443
            // here would collide with it and take both down. When the cluster
            // was on a different machine something had to bridge that gap; co-located,
            // the gap does not exist.
            hostPort: 8443,
            // xray relays with a PROXY protocol header carrying the real
            // client (\`xver\` in @jaritanet/vpn), and its connections arrive
            // from the node's cilium_host address, inside the pod range.
            // Trusted there only: a connection straight to the hostPort from
            // outside keeps its own address and cannot claim another. A
            // trusted connection without a header is taken as it is.
            //
            // The range also holds every pod, which must not be able to claim
            // an address; `traefik-proxy-protocol` below refuses them this
            // port rather than narrowing the range to cilium_host's address,
            // which Cilium picks at random from the node's podCIDR.
            proxyProtocol: {
              trustedIPs: ["10.42.0.0/16"],
            },
          },
        },
        // Per-route request rates, response codes and latencies — the other
        // half of "is anything actually broken". Only the labels are set here:
        // the chart enables its Prometheus endpoint by default and annotates
        // its own pod with `prometheus.io/scrape` and the metrics entrypoint's
        // port, which is what @jaritanet/metrics discovers it by. Adding a
        // `podAnnotations` block of our own is both redundant and rejected —
        // the key lives under `deployment`, and the chart's values schema
        // fails the release rather than ignoring it.
        //
        // `addRoutersLabels` is the one that is off by default and is the whole
        // point: without it the numbers are a single total for the estate.
        metrics: {
          prometheus: {
            addEntryPointsLabels: true,
            addRoutersLabels: true,
            addServicesLabels: true,
            // The chart's default boundaries are 0.1/0.3/1.2/5.0, so a p95
            // lands on 5 the moment anything exceeds 1.2 — measured on a
            // dashboard that answers in milliseconds. These resolve the range a
            // reverse proxy on a LAN actually operates in, and still have a
            // bucket left for "something is badly wrong".
            buckets: "0.05,0.1,0.25,0.5,1,2.5,5,10",
          },
        },
        service: {
          // `service.spec.type`, not `service.type` — same trap as
          // updateStrategy below. Left at the chart's LoadBalancer default it
          // never gets an address (k3s runs --disable=servicelb) and Helm waits
          // for one until it times out. hostPorts mean no load balancer is needed.
          spec: { type: "ClusterIP" },
        },
        // A route may proxy to a host outside the cluster through an
        // ExternalName Service (`Route.external`), as sbr.blit.cc's OpenWrt
        // feeds do to GitHub Pages. Off by default because it lets a route in
        // any namespace reach any outside host. Whatever can create routes
        // here, including the app packages other repositories publish, can
        // already run a pod that proxies anywhere, so this grants nothing new.
        providers: {
          kubernetesCRD: { allowExternalNameServices: true },
        },
        // ACME certificate resolver using Cloudflare DNS-01
        additionalArguments: [
          `--certificatesresolvers.letsencrypt.acme.email=${traefik.acmeEmail}`,
          "--certificatesresolvers.letsencrypt.acme.storage=/data/acme.json",
          "--certificatesresolvers.letsencrypt.acme.dnschallenge.provider=cloudflare",
          "--certificatesresolvers.letsencrypt.acme.dnschallenge.resolvers=1.1.1.1:53,8.8.8.8:53",
        ],
        env: [
          {
            name: "CF_DNS_API_TOKEN",
            valueFrom: {
              secretKeyRef: {
                key: "api-token",
                name: cfSecret.metadata.name,
              },
            },
          },
        ],
        // The token reaches Traefik as an environment variable, read once at
        // start, so a rotated token in the Secret is not seen until the pod is
        // replaced. Its hash on the pod template replaces the pod when the
        // token changes; without it, a rotation left Traefik on the revoked
        // token and every new certificate failed with 403s.
        deployment: {
          // ACME must work even when CoreDNS is on an offline agent.
          dnsPolicy: "Default",
          podAnnotations: {
            "jaritanet.radiosilence.dev/cloudflare-token": sha256hex(
              pulumi.output(cloudflareApiToken),
            ),
          },
        },
        persistence: {
          enabled: true,
          size: "128Mi",
        },
        // Single node with hostPort: the replacement pod cannot bind :80/:443
        // while the old one holds them, so the chart's default (maxUnavailable
        // 0, maxSurge 1) deadlocks — the new pod stays Pending forever and the
        // old one is never allowed to leave. Traefik sat 20 days on a stale pod
        // that way, silently ignoring chart bumps.
        //
        // Old pod goes first, then the new one binds. That is a few seconds of
        // no ingress per deploy, which is the price of one node and a hostPort.
        // This key is `updateStrategy`, NOT `deployment.strategy` — the latter
        // is not in the chart's values and was accepted and ignored.
        updateStrategy: {
          type: "RollingUpdate",
          rollingUpdate: { maxUnavailable: 1, maxSurge: 0 },
        },
        // No CPU limit. Every byte through the ingress pays for TLS here, so
        // throughput is CPU-bound: capped at 250m, CFS throttled two periods in
        // three during a single download and held the whole proxy to ~20 MB/s.
        // The request still reserves a quarter core for scheduling.
        resources: {
          requests: {
            cpu: "250m",
            memory: "288Mi",
          },
          limits: {
            memory: "1536Mi",
          },
        },
      },
      version: VERSIONS.traefikChart,
    },
    { provider },
  );

  // Keeps pods off the PROXY-protocol port, where any source in the pod range
  // may assert a client address and so evade every per-address rate limit
  // behind it. Xray reaches the port as the host identity (from cilium_host's
  // address), which a pod selector never matches, so the relay is untouched;
  // a pod reaches the same routes through Xray on :443 like any other client,
  // under its own address.
  //
  // A deny rule with default-deny off, so this removes one path and leaves
  // every other port as it was: an allow rule would put Traefik into default
  // deny on all of them. Selecting on the presence of the namespace label is
  // what makes it every namespace's pods; an empty selector would match this
  // namespace only.
  new k8s.apiextensions.CustomResource(
    "traefik-proxy-protocol",
    {
      apiVersion: "cilium.io/v2",
      kind: "CiliumNetworkPolicy",
      metadata: { name: "traefik-proxy-protocol", namespace },
      spec: {
        endpointSelector: {
          matchLabels: { "app.kubernetes.io/name": "traefik" },
        },
        enableDefaultDeny: { ingress: false, egress: false },
        ingressDeny: [
          {
            fromEndpoints: [
              {
                matchExpressions: [
                  { key: "io.kubernetes.pod.namespace", operator: "Exists" },
                ],
              },
            ],
            toPorts: [{ ports: [{ port: "8443", protocol: "TCP" }] }],
          },
        ],
      },
    },
    // Cilium's operator registers its CRDs at runtime, so on a new cluster
    // this waits for Traefik, which cannot become ready without a working CNI.
    { provider, dependsOn: [traefikRelease] },
  );

  return { traefikRelease };
}

/**
 * The Traefik rule for a route: a host, and optionally a set of paths within it.
 *
 * A bare `Host()` is what almost everything wants. `paths` exists for the one
 * hostname two services share — the identity provider answers the login,
 * consent and registration endpoints on the host whose bare rule is Hydra's, so
 * the specific rule has to be preferred over the general one. Traefik derives
 * priority from rule length, which would happen to be right here and would stop
 * being right the moment a hostname got longer, so it is stated rather than
 * inherited.
 */
export function routeMatch(hostname: string, paths?: string[]) {
  const host = `Host(\`${hostname}\`)`;
  return paths?.length ? `${host} && (${paths.join(" || ")})` : host;
}

/**
 * Creates a Traefik IngressRoute for a service.
 * Each service gets its own IngressRoute CRD pointing at its K8s Service,
 * with TLS handled by the shared letsencrypt cert resolver.
 */
export function createIngressRoute(
  provider: k8s.Provider,
  serviceName: string,
  hostname: string,
  namespace: pulumi.Input<string>,
  // IngressRoute is a kind the Traefik chart installs. Without this the CRD may
  // not exist yet: "no matches for kind IngressRoute in version traefik.io/v1alpha1".
  traefik?: pulumi.Resource,
  routing?: {
    // Inputs, so a path held in state (the XHTTP entry's) never has to be
    // written down to be routed.
    paths?: pulumi.Input<string>[];
    priority?: number;
    middlewares?: pulumi.Input<string>[];
    // A second route to the same service needs a name of its own; the
    // backend is still `serviceName`'s.
    name?: string;
    // False when a route on the same host already redirects these paths to
    // https, as a bare `Host()` route's redirect does for every path.
    redirect?: boolean;
    // Send to the Service's cluster IP rather than balance over its endpoints.
    // Traefik picks endpoints itself by default, which ignores the Service's
    // traffic policy; a Service that relies on `internalTrafficPolicy: Local`
    // needs this.
    nativeLB?: boolean;
    // The Service is an ExternalName for a host outside the cluster: see
    // `Route.external`. No HTTP route of its own, since the host's bare one
    // redirects every path.
    external?: boolean;
    dependsOn?: pulumi.Resource[];
  },
) {
  const routeName = routing?.name ?? serviceName;
  const dependsOn = [
    ...(traefik ? [traefik] : []),
    ...(routing?.dependsOn ?? []),
  ];
  const match = pulumi
    .all(routing?.paths ?? [])
    .apply((paths) => routeMatch(hostname, paths));
  // Carried by both routes: without it, two services sharing a hostname would
  // publish the same `Host()` rule on the http entrypoint and Traefik would
  // pick between two identical redirects.
  const rule = {
    kind: "Rule",
    match,
    ...(routing?.priority && { priority: routing.priority }),
  };

  const route = new k8s.apiextensions.CustomResource(
    `${routeName}-ingress-route`,
    {
      apiVersion: "traefik.io/v1alpha1",
      kind: "IngressRoute",
      metadata: {
        name: `${routeName}-ingress`,
        namespace,
      },
      spec: {
        entryPoints: ["websecure"],
        routes: [
          {
            ...rule,
            ...(routing?.middlewares?.length && {
              middlewares: routing.middlewares.map((name) => ({ name })),
            }),
            services: [
              routing?.external
                ? {
                    name: `${serviceName}-service`,
                    port: 443,
                    scheme: "https",
                    // The outside host picks what to serve by Host, and its
                    // name is also the SNI its certificate is checked against.
                    passHostHeader: false,
                  }
                : {
                    name: `${serviceName}-service`,
                    port: 80,
                    ...(routing?.nativeLB && { nativeLB: true }),
                  },
            ],
          },
        ],
        tls: {
          certResolver: "letsencrypt",
        },
      },
    },
    { provider, dependsOn },
  );

  if (routing?.redirect === false || routing?.external) return route;

  // HTTP -> HTTPS redirect
  new k8s.apiextensions.CustomResource(
    `${routeName}-ingress-redirect`,
    {
      apiVersion: "traefik.io/v1alpha1",
      kind: "IngressRoute",
      metadata: {
        name: `${routeName}-redirect`,
        namespace,
      },
      spec: {
        entryPoints: ["web"],
        routes: [
          {
            ...rule,
            middlewares: [
              {
                name: "redirect-https",
              },
            ],
            services: [
              {
                name: `${serviceName}-service`,
                port: 80,
              },
            ],
          },
        ],
      },
    },
    { provider, dependsOn },
  );

  return route;
}

/**
 * Traefik Middleware for HTTP -> HTTPS redirect, shared across all services.
 */
export function createRedirectMiddleware(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  // As with IngressRoute: Middleware is a CRD the chart brings.
  traefik?: pulumi.Resource,
) {
  new k8s.apiextensions.CustomResource(
    "redirect-https",
    {
      apiVersion: "traefik.io/v1alpha1",
      kind: "Middleware",
      metadata: {
        name: "redirect-https",
        namespace,
      },
      spec: {
        redirectScheme: {
          permanent: true,
          scheme: "https",
        },
      },
    },
    { provider, dependsOn: traefik ? [traefik] : [] },
  );
}

/**
 * Serves one exact path as another on the same service, by rewriting it.
 *
 * For a document published under two names: RFC 8414 clients ask an
 * authorization server for `/.well-known/oauth-authorization-server`, which
 * Hydra does not serve; its `/.well-known/openid-configuration` carries the
 * same fields. Serving one as the other keeps a single source, so the two can
 * never disagree. Priority 200 puts the exact path ahead of both the bare
 * `Host()` route and prefix routes at 100.
 */
export function createPathAlias(
  provider: k8s.Provider,
  name: string,
  opts: {
    hostname: string;
    from: string;
    to: string;
    service: string;
    namespace: pulumi.Input<string>;
    traefik?: pulumi.Resource;
  },
) {
  const dependsOn = opts.traefik ? [opts.traefik] : [];
  new k8s.apiextensions.CustomResource(
    `${name}-rewrite`,
    {
      apiVersion: "traefik.io/v1alpha1",
      kind: "Middleware",
      metadata: { name: `${name}-rewrite`, namespace: opts.namespace },
      spec: { replacePath: { path: opts.to } },
    },
    { provider, dependsOn },
  );
  new k8s.apiextensions.CustomResource(
    `${name}-alias`,
    {
      apiVersion: "traefik.io/v1alpha1",
      kind: "IngressRoute",
      metadata: { name: `${name}-alias`, namespace: opts.namespace },
      spec: {
        entryPoints: ["websecure"],
        routes: [
          {
            kind: "Rule",
            match: `Host(\`${opts.hostname}\`) && Path(\`${opts.from}\`)`,
            priority: 200,
            middlewares: [{ name: `${name}-rewrite` }],
            services: [{ name: opts.service, port: 80 }],
          },
        ],
        tls: { certResolver: "letsencrypt" },
      },
    },
    { provider, dependsOn },
  );
}
