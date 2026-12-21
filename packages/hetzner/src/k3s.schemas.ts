import * as z from "zod";
import { checkCiliumSupport } from "./compat.ts";

/**
 * A Kubernetes control plane on the VPS itself, so one `pulumi up` creates the
 * box, installs k3s and deploys into it.
 *
 * `cilium` is not optional in practice: k3s is installed with
 * `--flannel-backend=none` so Cilium can own networking, which means the node
 * stays NotReady until Cilium is deployed. It is also the whole point — flannel
 * has no policy engine, so every NetworkPolicy is inert under it
 * (see docs/architecture.md).
 *
 * Cilium's version has to match the cluster's, and the two reach the fleet by
 * entirely separate paths — `version` as an install argument and an upgrade
 * Plan against the nodes, `ciliumVersion` as a Helm chart version against the
 * cluster — so nothing downstream is in a position to notice they disagree.
 * `CILIUM_K8S_SUPPORT` holds the table and parsing enforces it, which makes a
 * half-bump a red preview rather than a cluster that comes up healthy and moves
 * no packets.
 */
export const K3sConfSchema = z
  .object({
    /**
     * The node's own address, on an interface that needs no mesh to exist, so
     * the control plane boots alone. Clients use the public IP instead.
     */
    gatewayAddress: z
      .ipv4()
      .startsWith("10.99.0.")
      .refine((ip) => !ip.endsWith(".0") && !ip.endsWith(".255")),
    ciliumVersion: z.string().default("1.20.0"),
    version: z.string().default("v1.36.3+k3s1"),
  })
  // `.check` rather than `.superRefine`: the latter wraps the object in a pipe,
  // which makes every field look reused to `z.toJSONSchema` and turns the
  // generated schema into `$ref`s for no gain.
  .check((ctx) => {
    const problem = checkCiliumSupport(
      ctx.value.ciliumVersion,
      ctx.value.version,
    );
    if (problem) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        message: problem,
        path: ["ciliumVersion"],
      });
    }
  });
