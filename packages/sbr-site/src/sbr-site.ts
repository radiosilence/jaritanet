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
 * redirected, and without the forwarding headers that carry the caller's
 * address, so a router reaches only sbr.blit.cc and GitHub never learns
 * which addresses run sbr: github.io is blocked or throttled in some of the
 * countries sbr is used in. The feed's own page, `/openwrt/`, is the site's.
 */
export function createSbrSite(
  provider: k8s.Provider,
  name: string,
  opts: {
    hostname?: string;
    namespace: pulumi.Input<string>;
    /** Middleware is a CRD the Traefik chart brings. */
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
  new k8s.core.v1.Service(
    feed,
    {
      metadata: { name: `${feed}-service`, namespace: opts.namespace },
      spec: {
        type: "ExternalName",
        externalName: FEED_ORIGIN,
        ports: [{ name: "https", port: 443 }],
      },
    },
    { provider },
  );
  const middleware = (suffix: string, spec: object) =>
    new k8s.apiextensions.CustomResource(
      `${feed}-${suffix}`,
      {
        apiVersion: "traefik.io/v1alpha1",
        kind: "Middleware",
        metadata: { name: `${feed}-${suffix}`, namespace: opts.namespace },
        spec,
      },
      { provider, dependsOn: opts.traefik ? [opts.traefik] : [] },
    ).metadata.name;
  const middlewares = [
    middleware("prefix", { addPrefix: { prefix: "/sbr" } }),
    // An empty value removes the header, and Traefik does not add these back
    // when it proxies.
    middleware("anonymous", {
      headers: {
        customRequestHeaders: Object.fromEntries(
          [
            "X-Forwarded-For",
            "X-Forwarded-Host",
            "X-Forwarded-Port",
            "X-Forwarded-Proto",
            "X-Forwarded-Server",
            "X-Real-Ip",
          ].map((header) => [header, ""]),
        ),
      },
    }),
  ];

  return {
    routes: [
      { service: name, hostname: opts.hostname },
      {
        service: feed,
        hostname: opts.hostname,
        // Files only, one directory below a package manager's: a directory
        // path would reach Pages, which answers it with a redirect to
        // github.io. Those go to the site, which has no such directory.
        paths: [
          "PathRegexp(`^/openwrt/(opkg|apk)/[^/]+/[^/]+$`)",
          "Path(`/openwrt/sbr.pub`)",
          "Path(`/openwrt/sbr.pem`)",
        ],
        // Ahead of the site's bare `Host()` route.
        priority: 100,
        middlewares,
        external: true,
      },
    ],
  };
}
