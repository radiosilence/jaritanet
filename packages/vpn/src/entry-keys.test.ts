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

const files: Record<string, string> = {};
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
        Object.assign(files, Secret.parse(args.inputs).stringData.value);
      }
      const value = generated(args.name);
      return {
        id: args.name,
        state: {
          ...args.inputs,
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
    expect(Object.keys(files)).toContain("second.json");
    expect(Object.keys(files)).toContain("second-443.yaml");
  });
});

describe("an entry's keys", () => {
  it.each([
    ["first", ""],
    ["second", "second-"],
  ])("%s serves the keys its clients are given", (node, prefix) => {
    const pair = realityKeypair(
      Buffer.from(generated(`${prefix}xray-reality-seed`), "hex"),
    );
    const { inbounds } = RealityConfig.parse(JSON.parse(files[`${node}.json`]));
    const client = clients.xray[node];
    expect(client).toEqual({
      publicKey: pair.publicKey,
      shortId: generated(`${prefix}xray-short-id`),
      uuids: { jc: generated(`${prefix}xray-uuid-jc`) },
    });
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
    expect(files[`${node}-cert.pem`]).toBe(certificate);
    expect(files[`${node}-key.pem`]).toBe(generated(`${prefix}hysteria-key`));
    const config = files[`${node}-443.yaml`];
    expect(config).toContain(`password: ${obfsPassword}\n`);
    expect(config).toContain(`    jc: ${passwords.jc}\n`);
    expect(config).toContain(`cert: /etc/hysteria/${node}-cert.pem\n`);
  });
});
