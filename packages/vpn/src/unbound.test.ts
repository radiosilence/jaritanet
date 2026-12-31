import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { expect, it, vi } from "vitest";
import { createUnbound } from "./unbound.ts";

/**
 * A pod on a node that is down counts against its DaemonSet's `maxUnavailable`, so
 * an entry shares none with another.
 */
it("gives each entry a DaemonSet that runs on it alone", async () => {
  const daemonSets: Record<string, unknown> = {};
  await pulumi.runtime.setMocks({
    call: (args) => args.inputs,
    newResource: (args) => {
      if (args.type === "kubernetes:apps/v1:DaemonSet") {
        daemonSets[args.name] = args.inputs;
      }
      return { id: args.name, state: args.inputs };
    },
  });
  await pulumi.runtime.runInPulumiStack(async () => {
    createUnbound(
      new k8s.Provider("test", { kubeconfig: "test" }),
      "test",
      [
        { node: "first", keyPrefix: "" },
        { node: "second", keyPrefix: "second-" },
      ],
      { label: "entry", taint: "reserved" },
    );
  });
  await vi.waitFor(() => expect(Object.keys(daemonSets)).toHaveLength(2));

  for (const [app, node] of [
    ["unbound", "first"],
    ["second-unbound", "second"],
  ]) {
    const pinned = [
      {
        matchFields: [{ key: "metadata.name", operator: "In", values: [node] }],
      },
    ];
    expect(daemonSets[app]).toMatchObject({
      metadata: { name: app },
      spec: {
        selector: { matchLabels: { app } },
        template: {
          metadata: { labels: { app } },
          spec: {
            affinity: {
              nodeAffinity: {
                requiredDuringSchedulingIgnoredDuringExecution: {
                  nodeSelectorTerms: pinned,
                },
              },
            },
          },
        },
      },
    });
  }
});
