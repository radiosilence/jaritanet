import { execFileSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";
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
 * What stands in a deploy's way, and the satellites that are down. Asks again
 * while something does, since a node that is restarting is back within a minute or
 * two. An answer it cannot read counts as none.
 */
export async function askForNodes(
  list: () => unknown,
  satellites: string[],
  { attempts, pause }: { attempts: number; pause: number },
) {
  for (let left = attempts - 1; ; left--) {
    let answer: { problem?: string; satellites: string[] };
    try {
      const down = nodesDown(list(), satellites);
      answer = {
        problem: down.core.length
          ? `Core nodes not Ready: ${down.core.join(", ")}.`
          : undefined,
        satellites: down.satellites,
      };
    } catch (error) {
      answer = {
        problem: `The cluster did not list its nodes: ${error}`,
        satellites: [],
      };
    }
    if (!answer.problem || left <= 0) return answer;
    // oxlint-disable-next-line no-await-in-loop -- each attempt waits for the last
    await setTimeout(pause);
  }
}

/**
 * Stops a deploy while a core node is down, before it changes anything.
 *
 * A DaemonSet expects no pod on a node that is down, so none of them reports a
 * lost machine, and a Deployment pinned to one takes minutes to time out.
 *
 * It runs in the preview that `pulumi up` starts with. A cluster that this
 * deploy is about to make has no kubeconfig yet there, so it is not asked, and
 * its first node, which has no network until Cilium is installed, stops nothing.
 * If that first deploy ends between the two, the next one finds the kubeconfig and
 * a node that is not Ready, and is refused.
 *
 * With CORE_NODES_DOWN=warn it asks once and only warns: for a pull request's plan,
 * and for a deploy that is itself the repair, such as that second one.
 */
export function requireCoreNodes(
  kubeconfig: pulumi.Output<string>,
  satellites: string[],
) {
  if (!pulumi.runtime.isDryRun()) return;
  const warnOnly = process.env.CORE_NODES_DOWN === "warn";

  kubeconfig.apply(async (config) => {
    const { problem, satellites: away } = await askForNodes(
      () => getNodes(config),
      satellites,
      { attempts: warnOnly ? 1 : 5, pause: 20_000 },
    );
    if (away.length) {
      pulumi.log.warn(
        `Satellite nodes not Ready: ${away.join(", ")}. The deploy goes on without them.`,
      );
    }
    if (problem && warnOnly) {
      pulumi.log.warn(problem);
    } else if (problem) {
      throw new pulumi.RunError(
        `${problem} To deploy a repair, see docs/recovery.md, "A core node is down".`,
      );
    }
  });
}
