import { execFileSync } from "node:child_process";
import * as pulumi from "@pulumi/pulumi";
import * as tls from "@pulumi/tls";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { createEdge } from "./edge.ts";
import { createEntryNode } from "./entry-node.ts";
import { createGateway } from "./gateway.ts";
import { hostKey, sshHostKeyOptions } from "./host-keys.ts";
import {
  EdgeConfSchema,
  EntryNodeConfSchema,
  GatewayConfSchema,
} from "./schemas.ts";
import { readK3sAgentToken } from "@jaritanet/hetzner";

const publicKey = (type: string, ...fields: string[]) =>
  `${type} ${Buffer.concat(
    [type, ...fields].map((field) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(field.length);
      return Buffer.concat([length, Buffer.from(field)]);
    }),
  ).toString("base64")}`;

const ed25519 = publicKey("ssh-ed25519", "a".repeat(32));

it("has a key for every server the stack connects to", async () => {
  vi.stubEnv("JARITANET_SECRETS", '{"githubClientSecret":"test"}');
  vi.stubEnv("CLOUDFLARE_TRAEFIK_TOKEN", "test");
  const { edges, entryNodes, gateway } = await import("./stack.ts");
  for (const server of [gateway, ...entryNodes, ...edges]) {
    expect(server.hostKey).toBe(hostKey(server.name));
  }
});

describe("hostKey", () => {
  it("takes the first line for a server, whatever type of key it holds", () => {
    const later = publicKey("ssh-of-the-future", "a", "b");
    const lines = (...keys: string[]) =>
      [
        "# comment",
        "",
        `other ${ed25519}`,
        ...keys.map((k) => `box ${k}`),
      ].join("\n");
    expect(hostKey("box", lines(`${ed25519} root@box`, later))).toBe(ed25519);
    expect(hostKey("box", lines(later, ed25519))).toBe(later);
  });

  it("says how to read a key that is missing", () => {
    expect(() => hostKey("box", `# box ${ed25519}\nboxes ${ed25519}`)).toThrow(
      'On box, run "cat /etc/ssh/ssh_host_ed25519_key.pub"',
    );
  });

  it.each([
    ["cut short", ed25519.slice(0, -4)],
    ["of another type than it says", ed25519.replace("ed25519", "ed448")],
    ["not a key", "ssh-ed25519 SHA256:2xOyJ0nq5nVh"],
  ])("refuses one that is %s", (_, key) => {
    expect(() => hostKey("box", `box ${key}`)).toThrow("not a whole");
  });
});

it("makes ssh accept the pinned keys alone, at any address", () => {
  const resolved = execFileSync(
    "ssh",
    ["-F", "/dev/null", "-G", ...sshHostKeyOptions("box"), "root@192.0.2.1"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  expect(resolved).toMatch(/^stricthostkeychecking (yes|true)$/m);
  expect(resolved).toMatch(/^hostkeyalias box$/m);
  expect(resolved).toMatch(
    /^userknownhostsfile .*\/packages\/infra\/known_hosts$/m,
  );
  expect(resolved).toMatch(/^globalknownhostsfile \/dev\/null$/m);
});

const Command = z.object({
  connection: z
    .object({ value: z.object({ hostKey: z.string().optional() }) })
    .transform(({ value }) => value),
  delete: z.unknown().optional(),
  update: z.unknown().optional(),
});

describe("the commands a deploy runs over SSH", () => {
  const commands = new Map<string, z.infer<typeof Command>>();
  /** What a changed connection does not run, or even update. */
  const readOnce = new Set<string>();

  beforeAll(async () => {
    await pulumi.runtime.setMocks({
      call: (args) => args.inputs,
      newResource: ({ inputs, name, type }) => {
        if (type === "command:remote:Command") {
          commands.set(name, Command.parse(inputs));
        }
        return {
          id: name,
          state: {
            ...inputs,
            stdout: "    certificate-authority-data: Q0E=",
            ipv4Address: "192.0.2.1",
            ipv6Address: "2001:db8::1",
          },
        };
      },
    });
    await pulumi.runtime.runInPulumiStack(async () => {
      pulumi.runtime.registerStackTransformation(({ name, opts }) => {
        if (opts.ignoreChanges?.includes("connection")) readOnce.add(name);
        return undefined;
      });
      const gateway = createGateway(
        GatewayConfSchema.parse({
          hostKey: "gateway key",
          hysteria: { hop: { from: 50000, to: 59999 } },
          k3s: { gatewayAddress: "10.99.0.1" },
        }),
        { adminSshKey: "admin", clusterName: "test" },
      );
      const { install } = gateway.k3s;
      createEntryNode(
        EntryNodeConfSchema.parse({
          country: "EE",
          host: "192.0.2.2",
          hostKey: "node key",
          installed: "2026-01-01",
          ipv6: null,
          name: "node",
        }),
        {
          adminSshKey: "admin",
          dependsOn: [],
          gatewaySshKey: gateway.sshKey,
          hysteria: { ports: [443] },
          join: {
            token: readK3sAgentToken(
              gateway.connection,
              gateway.server,
              install,
            ),
            url: "https://192.0.2.1:6443",
          },
          k3s: GatewayConfSchema.shape.k3s.parse({
            gatewayAddress: "10.99.0.1",
          }),
          reservedTaint: "test",
        },
      );
      const edge = (conf: z.input<typeof EdgeConfSchema>) =>
        createEdge(
          EdgeConfSchema.parse(conf),
          [{ name: "owner", role: "admin" }],
          { addresses: [], tcp: [], udp: [] },
          "admin",
          undefined,
          new tls.PrivateKey(`${conf.name}-gateway-key`, {
            algorithm: "ED25519",
          }),
        );
      edge({ hostKey: "edge key", name: "edge" });
      edge({ host: "192.0.2.3", hostKey: "box key", name: "box" });
      return {};
    });
    // Resolves once every registration has gone out.
    await pulumi.runtime.disconnect();
  });

  const named = (test: (command: z.infer<typeof Command>) => boolean) =>
    [...commands].flatMap(([name, c]) => (test(c) ? [name] : [])).toSorted();

  it("pin their own server's key", () => {
    expect(named((c) => !c.connection.hostKey)).toEqual([]);
    for (const [server, prefix] of [
      ["node", /^node-/],
      ["edge", /^edge-/],
      ["box", /^box-/],
      ["gateway", /^(gateway|k3s)-/],
    ] as const) {
      const keys = [...commands]
        .filter(([name]) => prefix.test(name))
        .map(([, c]) => c.connection.hostKey);
      expect(new Set(keys)).toEqual(new Set([`${server} key`]));
    }
  });

  it("run nothing when only the key changes, but for checks and an edge's public key", () => {
    expect([...readOnce].toSorted()).toEqual([
      "k3s-agent-token",
      "k3s-kubeconfig",
    ]);
    const rerun = named((c) => c.update !== "cat >/dev/null");
    expect(rerun.filter((name) => !readOnce.has(name))).toEqual([
      "box-box",
      "box-xray-public-key",
      "edge-xray-public-key",
      "k3s-kubeconfig-check",
      "node-box",
    ]);
  });

  it("have no delete script, which would meet a reinstalled box with its old key", () => {
    expect(named((c) => c.delete !== undefined)).toEqual([]);
  });
});
