import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { expect, it, vi } from "vitest";
import { createExit } from "./exit.ts";

it("registers an exit with no Node lookup or patch while its host is absent", async () => {
  const resources: pulumi.runtime.MockResourceArgs[] = [];
  await pulumi.runtime.setMocks({
    call: (args) => {
      throw new Error(`Unexpected lookup: ${args.token}`);
    },
    newResource: (args) => {
      resources.push(args);
      return {
        id: args.name,
        state: { ...args.inputs, result: "test-password" },
      };
    },
  });
  await pulumi.runtime.runInPulumiStack(async () => {
    const provider = new k8s.Provider("test", { kubeconfig: "test" });
    createExit(
      provider,
      "test",
      {
        name: "home",
        node: "lady",
        method: "aes-256-gcm",
        port: 23456,
        server: "10.91.195.101",
      },
      "reserved",
    );
  });
  await vi.waitFor(() => {
    expect(
      resources.find((r) => r.type === "kubernetes:apps/v1:DaemonSet")?.inputs,
    ).toMatchObject({
      spec: {
        template: {
          spec: {
            affinity: {
              nodeAffinity: {
                requiredDuringSchedulingIgnoredDuringExecution: {
                  nodeSelectorTerms: [
                    {
                      matchFields: [
                        {
                          key: "metadata.name",
                          operator: "In",
                          values: ["lady"],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
      },
    });
  });
  expect(resources.map((r) => r.type)).not.toContain(
    "kubernetes:core/v1:NodePatch",
  );
});
