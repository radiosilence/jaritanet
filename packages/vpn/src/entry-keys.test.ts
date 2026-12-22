import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { HysteriaConfSchema } from "./hysteria.schemas.ts";
import { createHysteria } from "./hysteria.ts";
import { realityKeypair } from "./reality.ts";
import { XrayConfSchema } from "./xray.schemas.ts";
import { createXray } from "./xray.ts";

/** A stable stand-in for the value a resource of this name generates. */
const generated = (name: string) =>
  createHash("sha256").update(name).digest("hex");

const Secret = z.object({
  stringData: z.object({ value: z.record(z.string(), z.string()) }),
});
const DaemonSet = z.object({
  spec: z.object({
    selector: z.object({ matchLabels: z.object({ app: z.string() }) }),
    template: z.object({
      metadata: z.object({ labels: z.object({ app: z.string() }) }),
      spec: z.object({
        affinity: z.object({
          nodeAffinity: z.object({
            requiredDuringSchedulingIgnoredDuringExecution: z.object({
              nodeSelectorTerms: z.array(z.unknown()),
            }),
          }),
        }),
        volumes: z.array(
          z.object({ secret: z.object({ secretName: z.string() }) }),
        ),
      }),
    }),
  }),
});
const RealityConfig = z.object({
  inbounds: z.array(
    z.object({
      settings: z.object({ clients: z.array(z.object({ id: z.string() })) }),
      streamSettings: z.object({
        realitySettings: z.object({
          privateKey: z.string(),
          shortIds: z.array(z.string()),
        }),
      }),
    }),
  ),
});

const secrets: Record<string, Record<string, string>> = {};
const daemonSets: Record<string, z.infer<typeof DaemonSet>["spec"]> = {};
let clients: {
  xray: Record<
    string,
    { publicKey: string; shortId: string; uuids: Record<string, string> }
  >;
  hysteria: Record<
    string,
    {
      certificate: string;
      obfsPassword: string;
      passwords: Record<string, string>;
    }
  >;
};

beforeAll(async () => {
  await pulumi.runtime.setMocks({
    call: (args) => args.inputs,
    newResource: (args) => {
      if (args.type === "kubernetes:core/v1:Secret") {
        secrets[args.name] = Secret.parse(args.inputs).stringData.value;
      }
      if (args.type === "kubernetes:apps/v1:DaemonSet") {
        daemonSets[args.name] = DaemonSet.parse(args.inputs).spec;
      }
      const value = generated(args.name);
      return {
        id: args.name,
        state: {
          ...args.inputs,
          metadata: { ...args.inputs.metadata, name: args.name },
          hex: value,
          result: value,
          certPem: value,
          privateKeyPem: value,
        },
      };
    },
  });
  await pulumi.runtime.runInPulumiStack(async () => {
    const provider = new k8s.Provider("test", { kubeconfig: "test" });
    const placement = { label: "entry", taint: "reserved" };
    const hosts = { addresses: ["192.0.2.1"], tcp: [443], udp: [] };
    const users = [{ name: "jc", role: "admin" as const }];
    const entries = [
      { node: "first", keyPrefix: "" },
      { node: "second", keyPrefix: "second-" },
    ];
    const hysteria = createHysteria(
      provider,
      "test",
      HysteriaConfSchema.parse({}),
      entries,
      users,
      placement,
      hosts,
      "1",
    );
    const { clients: xray } = createXray(
      provider,
      "test",
      entries.map((e) => ({
        ...e,
        xray: XrayConfSchema.parse({
          serverNames: ["www.example.com"],
          xhttpRealityPort: 2053,
        }),
      })),
      users,
      placement,
      hosts,
      "1",
    );
    pulumi.output({ xray, hysteria }).apply((c) => {
      clients = c;
    });
  });
  await vi.waitFor(() => {
    expect(clients).toBeDefined();
    expect(Object.keys(daemonSets)).toHaveLength(4);
  });
});

describe.each([
  ["first", "", "second-"],
  ["second", "second-", ""],
])("the entry on %s", (node, prefix, other) => {
  it("serves the credentials its clients are given", () => {
    const pair = realityKeypair(
      Buffer.from(generated(`${prefix}xray-reality-seed`), "hex"),
    );
    const client = clients.xray[node];
    expect(client).toEqual({
      publicKey: pair.publicKey,
      shortId: generated(`${prefix}xray-short-id`),
      uuids: { jc: generated(`${prefix}xray-uuid-jc`) },
    });
    const { inbounds } = RealityConfig.parse(
      JSON.parse(secrets[`${prefix}xray-config`]["config.json"]),
    );
    expect(inbounds).toHaveLength(2);
    for (const { settings, streamSettings } of inbounds) {
      expect(settings.clients).toEqual([{ id: client.uuids.jc }]);
      expect(streamSettings.realitySettings).toEqual({
        privateKey: pair.privateKey,
        shortIds: [client.shortId],
      });
    }

    const { certificate, obfsPassword, passwords } = clients.hysteria[node];
    expect(obfsPassword).toBe(generated(`${prefix}hysteria-obfs`));
    expect(passwords).toEqual({ jc: generated(`${prefix}hysteria-auth-jc`) });
    const files = secrets[`${prefix}hysteria-config`];
    expect(files["cert.pem"]).toBe(certificate);
    expect(files["key.pem"]).toBe(generated(`${prefix}hysteria-key`));
    expect(files["config-443.yaml"]).toContain(`password: ${obfsPassword}\n`);
    expect(files["config-443.yaml"]).toContain(`    jc: ${passwords.jc}\n`);
  });

  it.each(["xray", "hysteria"])("runs %s there alone, on its Secret", (app) => {
    const { selector, template } = daemonSets[`${prefix}${app}`];
    expect(template.metadata.labels).toEqual(selector.matchLabels);
    expect(selector.matchLabels.app).toBe(`${prefix}${app}`);
    expect(
      template.spec.affinity.nodeAffinity
        .requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms,
    ).toEqual([
      {
        matchFields: [{ key: "metadata.name", operator: "In", values: [node] }],
      },
    ]);
    expect(template.spec.volumes).toEqual([
      { secret: { secretName: `${prefix}${app}-config` } },
    ]);
  });

  it("holds none of the other entry's credentials", () => {
    const own = JSON.stringify([
      secrets[`${prefix}xray-config`],
      secrets[`${prefix}hysteria-config`],
    ]);
    const { privateKey } = realityKeypair(
      Buffer.from(generated(`${other}xray-reality-seed`), "hex"),
    );
    for (const value of [
      privateKey,
      ...[
        "xray-short-id",
        "xray-uuid-jc",
        "hysteria-obfs",
        "hysteria-auth-jc",
        "hysteria-key",
      ].map((name) => generated(`${other}${name}`)),
    ]) {
      expect(own).not.toContain(value);
    }
  });
});
