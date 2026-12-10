import { createService, type Deployed } from "@jaritanet/k8s";
import * as k8s from "@pulumi/kubernetes";
import type * as pulumi from "@pulumi/pulumi";
import { VERSIONS } from "./versions.ts";

/** Where sbr's release workflow publishes the OpenWrt feeds. */
const FEED_ORIGIN = "radiosilence.github.io";

/**
 * sbr's website and its app's privacy policy: static bytes behind nano-web,
 * the same shape as koan.rocks. The image is built by the sbr repository from
 * its `site/` directory, beside the benchmarks its charts are drawn from.
 *
 * The OpenWrt feeds under `/openwrt/` are proxied from GitHub Pages, where
 * each sbr release publishes them, rather than built into the image: the
 * site image follows main, the feeds follow releases, and the packages are
 * tens of megabytes nano-web would hold in memory. Proxied rather than
 * redirected, so a router only ever reaches sbr.blit.cc: github.io is
 * blocked or throttled in some of the countries sbr is used in, and GitHub
 * never sees the routers' addresses. The feed's own page, `/openwrt/`, is the
 * site's.
 */
export function createSbrSite(
  provider: k8s.Provider,
  name: string,
  opts: {
    hostname?: string;
    namespace: pulumi.Input<string>;
    /** Middleware and IngressRoute are CRDs the Traefik chart brings. */
    traefik?: pulumi.Resource;
  },
): Deployed {
  createService(provider, name, {
    // Public-facing, so no egress at all; non-root and capability-free as
    // blit is, for the same reasons.
    networkPolicy: true,
    replicas: 1,
    healthCheck: {},
    // Not yet measured: a handful of pages, held in memory by nano-web.
    resources: {
      requests: { cpu: "10m", memory: "64Mi" },
      limits: { memory: "1Gi" },
    },
    image: {
      repository: "ghcr.io/radiosilence/sbr-site",
      tag: VERSIONS.sbrSite,
    },
    httpPort: 3000,
  });

  if (!opts.hostname) return { routes: [] };

  const feed = `${name}-openwrt-feed`;
  const dependsOn = opts.traefik ? [opts.traefik] : [];
  const origin = new k8s.core.v1.Service(
    feed,
    {
      metadata: { name: feed, namespace: opts.namespace },
      spec: {
        type: "ExternalName",
        externalName: FEED_ORIGIN,
        ports: [{ name: "https", port: 443 }],
      },
    },
    { provider },
  );
  const prefix = new k8s.apiextensions.CustomResource(
    `${feed}-prefix`,
    {
      apiVersion: "traefik.io/v1alpha1",
      kind: "Middleware",
      metadata: { name: `${feed}-prefix`, namespace: opts.namespace },
      spec: { addPrefix: { prefix: "/sbr" } },
    },
    { provider, dependsOn },
  );
  // Only the feed's files: the index and packages under each package
  // manager's directory, and the two public keys a router is told to trust.
  // Priority 100 puts them ahead of the site's bare `Host()` route.
  const paths = [
    "PathPrefix(`/openwrt/opkg/`)",
    "PathPrefix(`/openwrt/apk/`)",
    "Path(`/openwrt/sbr.pub`)",
    "Path(`/openwrt/sbr.pem`)",
  ];
  new k8s.apiextensions.CustomResource(
    `${feed}-ingress-route`,
    {
      apiVersion: "traefik.io/v1alpha1",
      kind: "IngressRoute",
      metadata: { name: `${feed}-ingress`, namespace: opts.namespace },
      spec: {
        entryPoints: ["websecure"],
        routes: [
          {
            kind: "Rule",
            match: `Host(\`${opts.hostname}\`) && (${paths.join(" || ")})`,
            priority: 100,
            middlewares: [{ name: prefix.metadata.name }],
            services: [
              {
                name: origin.metadata.name,
                port: 443,
                scheme: "https",
                // Pages picks the site by Host. The upstream's own name is
                // also the SNI and what its certificate is checked against.
                passHostHeader: false,
              },
            ],
          },
        ],
        tls: { certResolver: "letsencrypt" },
      },
    },
    { provider, dependsOn: [...dependsOn, origin] },
  );

  return { routes: [{ service: name, hostname: opts.hostname }] };
}
