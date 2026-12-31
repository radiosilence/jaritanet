import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { createMetrics } from "./metrics.ts";

type Taint = { key: string; effect: string };

const DaemonSet = z.object({
  metadata: z.object({
    annotations: z.record(z.string(), z.string()).default({}),
  }),
  spec: z.object({
    updateStrategy: z.object({
      rollingUpdate: z.object({ maxUnavailable: z.number() }),
    }),
    template: z.object({
      spec: z.object({
        tolerations: z.array(
          z.strictObject({ key: z.string(), operator: z.literal("Exists") }),
        ),
      }),
    }),
  }),
});
const daemonSets: Record<string, z.infer<typeof DaemonSet>> = {};

beforeAll(async () => {
  await pulumi.runtime.setMocks({
    call: (args) => args.inputs,
    newResource: (args) => {
      if (args.type === "kubernetes:apps/v1:DaemonSet") {
        daemonSets[args.name] = DaemonSet.parse(args.inputs);
      }
      return { id: args.name, state: args.inputs };
    },
  });
  await pulumi.runtime.runInPulumiStack(async () => {
    createMetrics(new k8s.Provider("test", { kubeconfig: "test" }), "test", {
      storageNode: "gateway",
      nodeTaints: ["reserved"],
      nodesDown: 2,
    });
  });
  await vi.waitFor(() => expect(Object.keys(daemonSets)).toHaveLength(2));
});

/** What Kubernetes adds to every DaemonSet's pods. */
const ADDED = new Set(
  [
    "not-ready:NoExecute",
    "unreachable:NoExecute",
    "disk-pressure:NoSchedule",
    "memory-pressure:NoSchedule",
    "pid-pressure:NoSchedule",
    "unschedulable:NoSchedule",
  ].map((taint) => `node.kubernetes.io/${taint}`),
);

/** The taints of a node whose kubelet has stopped answering, or says it is not Ready. */
const down = (key: "unreachable" | "not-ready") =>
  ["NoSchedule", "NoExecute"].map((effect) => ({
    key: `node.kubernetes.io/${key}`,
    effect,
  }));
const reserved = { key: "reserved", effect: "NoSchedule" };

/**
 * Kubernetes counts a node among those that need a pod when the pod tolerates
 * all of its taints, and Pulumi waits for as many available pods as it counts.
 */
describe.each(["metrics-node-exporter", "metrics-vmagent"])("%s", (name) => {
  const untolerated = (taints: Taint[]) => {
    const { tolerations } = daemonSets[name].spec.template.spec;
    return taints.filter(
      ({ key, effect }) =>
        !ADDED.has(`${key}:${effect}`) &&
        !tolerations.some((toleration) => toleration.key === key),
    );
  };

  it("does not make a deploy wait for a node that is down", () => {
    for (const key of ["unreachable", "not-ready"] as const) {
      expect(untolerated(down(key))).not.toEqual([]);
      expect(untolerated([reserved, ...down(key)])).not.toEqual([]);
    }
  });

  it("leaves the pod of a node that is down where it is", () => {
    const evicting = untolerated([reserved, ...down("unreachable")]).filter(
      ({ effect }) => effect === "NoExecute",
    );
    expect(evicting).toEqual([]);
  });

  /** `rollingUpdate` in Kubernetes takes one from the limit for each of them. */
  it("still updates the other nodes while as many as allowed are down", () => {
    const { maxUnavailable } =
      daemonSets[name].spec.updateStrategy.rollingUpdate;
    expect(maxUnavailable - 2).toBe(1);
  });

  it("makes a deploy wait for the pod of every Ready node", () => {
    expect(untolerated([])).toEqual([]);
    expect(untolerated([reserved])).toEqual([]);
    expect(daemonSets[name].metadata.annotations).not.toHaveProperty(
      "pulumi.com/skipAwait",
    );
  });
});
