import * as z from "zod";
import { groups } from "./account.ts";

const Nodes = z.object({
  items: z.array(
    z.object({
      metadata: z.object({ name: z.string() }),
      spec: z.object({ podCIDR: z.string() }),
    }),
  ),
});

/**
 * A route to each server's pods, from `kubectl get nodes`.
 *
 * Throws unless the cluster and "Jaritanet servers" name the same machines.
 * Going by the nodes alone, one missing from the answer would lose its route.
 */
export function podRoutes(kubectl: unknown) {
  const { items } = Nodes.parse(kubectl);
  const servers = groups["Jaritanet servers"];
  const nodes = items.map(({ metadata }) => metadata.name);
  if (nodes.toSorted().join() !== servers.toSorted().join()) {
    throw new Error(
      `The cluster has the nodes ${nodes.join(", ")}, and packages/netbird/src/account.ts the servers ${servers.join(", ")}`,
    );
  }
  return items.map(({ metadata: { name }, spec: { podCIDR } }) => ({
    networkId: `k3s-${name}`,
    network: podCIDR,
    peer: name,
    description: `Jaritanet ${name}`,
  }));
}
