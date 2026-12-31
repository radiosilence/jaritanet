import { execFileSync } from "node:child_process";
import * as pulumi from "@pulumi/pulumi";
import * as z from "zod";

const Nodes = z.object({
  items: z.array(
    z.object({
      metadata: z.object({ name: z.string() }),
      status: z.object({
        conditions: z.array(z.object({ type: z.string(), status: z.string() })),
      }),
    }),
  ),
});

/**
 * The nodes that are not Ready, from `kubectl get nodes`, apart by whether a
 * deploy can do without them. Only a node named as a satellite is one, so a node
 * nobody has classified is core.
 */
export function nodesDown(kubectl: unknown, satellites: string[]) {
  const down = Nodes.parse(kubectl)
    .items.filter(
      ({ status }) =>
        !status.conditions.some(
          ({ type, status }) => type === "Ready" && status === "True",
        ),
    )
    .map(({ metadata }) => metadata.name);
  return {
    core: down.filter((name) => !satellites.includes(name)),
    satellites: down.filter((name) => satellites.includes(name)),
  };
}

const getNodes = (kubeconfig: string): unknown =>
  JSON.parse(
    // Through cat for the reason packages/netbird/src/main.ts gives.
    execFileSync(
      "sh",
      ["-c", "cat | kubectl --kubeconfig /dev/stdin get nodes -o json"],
      {
        encoding: "utf8",
        input: kubeconfig,
        // Not the stack's secrets, which are in this process's environment.
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        stdio: "pipe",
        timeout: 20_000,
      },
    ),
  );

/**
 * Stops a deploy while a core node is down, before it changes anything.
 *
 * A DaemonSet expects no pod on a node that is down, so none of them reports a
 * lost machine, and a Deployment pinned to one takes minutes to time out.
 *
 * It runs in the preview that `pulumi up` starts with. A cluster that this
 * deploy is about to make has no kubeconfig yet there, so it is not asked, and
 * its first node, which has no network until Cilium is installed, stops nothing.
 *
 * With CORE_NODES_DOWN=warn it only warns: for a pull request's plan, and for a
 * deploy that is itself the repair.
 */
export function requireCoreNodes(
  kubeconfig: pulumi.Output<string>,
  satellites: string[],
) {
  if (!pulumi.runtime.isDryRun()) return;

  const refuse = (message: string) => {
    if (process.env.CORE_NODES_DOWN !== "warn") {
      throw new pulumi.RunError(
        `${message} To deploy a repair, see docs/recovery.md, "A core node is down".`,
      );
    }
    pulumi.log.warn(message);
  };

  kubeconfig.apply((config) => {
    let nodes: unknown;
    try {
      nodes = getNodes(config);
    } catch (error) {
      return refuse(`The cluster did not list its nodes: ${error}`);
    }
    const down = nodesDown(nodes, satellites);
    if (down.satellites.length) {
      pulumi.log.warn(
        `Satellite nodes not Ready: ${down.satellites.join(", ")}. The deploy goes on without them.`,
      );
    }
    if (down.core.length) {
      refuse(`Core nodes not Ready: ${down.core.join(", ")}.`);
    }
  });
}
