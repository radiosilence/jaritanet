import { createService, type Deployed } from "@jaritanet/k8s";
import type * as k8s from "@pulumi/kubernetes";
import { VERSIONS } from "./versions.ts";

/**
 * radiosilence.dev: the index of the small projects on its subdomains, static
 * bytes behind nano-web, the same shape as blit. The projects themselves are on
 * GitHub Pages; see `pagesSites` in infra's `stack.ts`.
 */
export function createRadiosilenceSite(
  provider: k8s.Provider,
  name: string,
  opts: { hostname?: string },
): Deployed {
  createService(provider, name, {
    // Public-facing, so no egress at all; non-root and capability-free as
    // blit is, for the same reasons.
    networkPolicy: true,
    replicas: 1,
    healthCheck: {},
    resources: {
      requests: { cpu: "10m", memory: "64Mi" },
      limits: { memory: "1Gi" },
    },
    image: {
      repository: "ghcr.io/radiosilence/radiosilence-site",
      tag: VERSIONS.radiosilenceSite,
    },
    httpPort: 3000,
  });

  return {
    routes: opts.hostname ? [{ service: name, hostname: opts.hostname }] : [],
  };
}
