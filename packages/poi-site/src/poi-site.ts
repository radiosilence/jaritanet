import { createService, type Deployed } from "@jaritanet/k8s";
import type * as k8s from "@pulumi/kubernetes";
import { VERSIONS } from "./versions.ts";

/**
 * The Person of Interest fan site, from `poi/` in radiosilence.dev's
 * repository. A program rather than static bytes behind nano-web, since a page
 * is worked out from its address, and answers curl with text and a browser
 * with HTML. It keeps nothing.
 */
export function createPoiSite(
  provider: k8s.Provider,
  name: string,
  opts: { hostname?: string },
): Deployed {
  createService(provider, name, {
    // Public-facing, and it asks nothing of anybody, so no egress at all.
    networkPolicy: true,
    replicas: 1,
    // Not nano-web, so it has no `/_health`.
    healthCheck: { path: "/healthz" },
    // Used 16 MiB at most, drawing its pictures and at a thousand requests a second.
    resources: {
      requests: { cpu: "10m", memory: "32Mi" },
      limits: { memory: "256Mi" },
    },
    image: {
      repository: "ghcr.io/radiosilence/poi-site",
      tag: VERSIONS.poiSite,
    },
    httpPort: 3000,
  });

  return {
    routes: opts.hostname ? [{ service: name, hostname: opts.hostname }] : [],
  };
}
