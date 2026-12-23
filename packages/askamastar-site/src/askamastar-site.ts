import { createService, type Deployed } from "@jaritanet/k8s";
import type * as k8s from "@pulumi/kubernetes";
import { VERSIONS } from "./versions.ts";

/**
 * askamastar's website: its docs, and its kitchen example running for whoever
 * is reading. A program rather than static bytes behind nano-web, since the
 * site is an application of the crate, and it keeps nothing: the kitchen is in
 * memory and begins again by itself.
 *
 * One replica, because everybody who has it open shares that kitchen.
 */
export function createAskamastarSite(
  provider: k8s.Provider,
  name: string,
  opts: { hostname?: string },
): Deployed {
  createService(provider, name, {
    // Public-facing, and it asks nothing of anybody, so no egress at all.
    networkPolicy: true,
    replicas: 1,
    // Not nano-web, so it has no `/_health`.
    healthCheck: { path: "/" },
    // Not yet measured under load.
    resources: {
      requests: { cpu: "10m", memory: "32Mi" },
      limits: { memory: "256Mi" },
    },
    image: {
      repository: "ghcr.io/radiosilence/askamastar-site",
      tag: VERSIONS.askamastarSite,
    },
    httpPort: 3000,
  });

  return {
    routes: opts.hostname ? [{ service: name, hostname: opts.hostname }] : [],
  };
}
