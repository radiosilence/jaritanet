import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { PRIVATE_CIDRS } from "./destinations.ts";
import { createExit } from "./exit.ts";
import { HysteriaConfSchema } from "./hysteria.schemas.ts";
import { createHysteria } from "./hysteria.ts";
import { VERSIONS } from "./versions.ts";
import { XrayConfSchema } from "./xray.schemas.ts";
import { createXray } from "./xray.ts";

/**
 * Runs the real binaries, at the versions deployed, over the configs the stack
 * renders. Skipped without docker, except in CI.
 */
const docker = (args: string[]) => {
  try {
    execFileSync("docker", args, { stdio: "ignore", timeout: 120_000 });
    return true;
  } catch {
    return false;
  }
};
const runnable =
  Boolean(process.env.CI) ||
  (docker(["version"]) &&
    [VERSIONS.hysteria, VERSIONS.ssRust, VERSIONS.xray].every(
      (image) =>
        docker(["image", "inspect", image]) ||
        docker(["pull", "--quiet", image]),
    ));

const HOST = "192.0.2.1";
const HOST6 = "2001:db8::1";
const hosts = { addresses: [HOST, HOST6], tcp: [443], udp: [3479] };

/** The files of each transport's Secret, by its resource name. */
async function render() {
  const secrets: Record<string, Record<string, string>> = {};
  await pulumi.runtime.setMocks({
    call: (args) => args.inputs,
    newResource: (args) => {
      if (args.type === "kubernetes:core/v1:Secret") {
        // Wrapped, because it holds secrets.
        const { stringData } = z
          .object({
            stringData: z.object({ value: z.record(z.string(), z.string()) }),
          })
          .parse(args.inputs);
        secrets[args.name] = stringData.value;
      }
      return {
        id: args.name,
        state: {
          ...args.inputs,
          hex: "ab".repeat(args.inputs.length ?? args.inputs.byteLength ?? 1),
          result:
            args.type === "random:index/randomUuid:RandomUuid"
              ? `11111111-1111-1111-1111-${args.name.endsWith("jc") ? "1" : "2"}11111111111`
              : "test-password",
          certPem: "unused",
          privateKeyPem: "unused",
        },
      };
    },
  });
  await pulumi.runtime.runInPulumiStack(async () => {
    const provider = new k8s.Provider("test", { kubeconfig: "test" });
    const entry = { label: "entry", taint: "reserved" };
    const users = [
      { name: "jc", role: "admin" as const },
      { name: "guest1", role: "guest" as const },
    ];
    createHysteria(
      provider,
      "test",
      HysteriaConfSchema.parse({}),
      [{ node: "node", keyPrefix: "" }],
      users,
      entry,
      hosts,
      "1",
    );
    createXray(
      provider,
      "test",
      [
        {
          node: "node",
          keyPrefix: "",
          xray: XrayConfSchema.parse({ serverNames: ["www.example.com"] }),
        },
      ],
      users,
      entry,
      hosts,
      "1",
    );
    createExit(
      provider,
      "test",
      {
        name: "home",
        node: "node",
        method: "aes-256-gcm",
        port: 23456,
        server: "10.91.0.1",
      },
      "reserved",
    );
  });
  await vi.waitFor(() => expect(Object.keys(secrets)).toHaveLength(3));
  return secrets;
}

describe.skipIf(!runnable)("rendered configs", { timeout: 120_000 }, () => {
  let dir = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "jaritanet-transports-"));
    for (const [secret, files] of Object.entries(await render())) {
      await mkdir(join(dir, secret));
      for (const [name, body] of Object.entries(files)) {
        await writeFile(join(dir, secret, name), body);
      }
    }
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  /** Runs one container over the configs, offline, and returns its output. */
  const run = async (image: string, args: string[], entrypoint?: string) => {
    const { stdout, stderr } = await promisify(execFile)("docker", [
      "run",
      "--rm",
      "--network=none",
      "--user=0",
      `--volume=${dir}:/config:ro`,
      ...(entrypoint ? [`--entrypoint=${entrypoint}`] : []),
      image,
      ...args,
    ]);
    return stdout + stderr;
  };

  it("Hysteria allows and rejects what it should", async () => {
    const cases = [
      ["reject", "10.42.0.1:80"],
      ["reject", "10.99.0.1:6443"],
      ["reject", "192.168.50.1:80"],
      ["reject", "127.0.0.1:80"],
      ["reject", "[::ffff:127.0.0.1]:80"],
      ["reject", "[::1]:53"],
      ["reject", "[fe80::1]:80"],
      ["reject", `${HOST}:10250`],
      ["reject", `[${HOST6}]:10250`],
      ["reject", `${HOST}:443 --proto udp`],
      ["reject", `a.example:10250 --ipv4 10.91.0.1 --ipv6 ${HOST6}`],
      // Names, by what they resolve to.
      ["reject", "a.example:80 --ipv4 192.168.50.1"],
      ["reject", "a.example:80 --ipv4 192.168.50.1 --ipv6 2606:4700::1111"],
      ["reject", "a.example:80 --ipv4 10.91.0.1 --ipv6 fd00::1"],
      ["reject", `a.example:443 --ipv4 10.42.0.1 --ipv6 ${HOST6}`],
      ["direct", "10.91.0.1:22"],
      ["direct", "127.0.0.1:53"],
      ["direct", "127.0.0.1:53 --proto udp"],
      ["direct", `${HOST}:443`],
      ["direct", `[${HOST6}]:443`],
      ["direct", `${HOST}:3479 --proto udp`],
      ["direct", "1.1.1.1:443 --proto udp"],
      ["direct", "a.example:443 --ipv4 1.1.1.1 --ipv6 2606:4700::1111"],
    ] as const;
    const script = cases
      .map(([, request]) => `hysteria acl test -c "$0" ${request}`)
      .join(" && ");
    const output = await run(
      VERSIONS.hysteria,
      ["-c", script, "/config/hysteria-config/config-443.yaml"],
      "sh",
    );
    const outbounds = [...output.matchAll(/^Outbound: +(\w+)/gm)];
    expect(outbounds.map((m, i) => [m[1], cases[i]?.[1]])).toEqual(cases);
  });

  it("Hysteria starts", async () => {
    const script = `mkdir -p /etc/hysteria && cd /etc/hysteria &&
hysteria cert --host www.bing.com --cert cert.pem --key key.pem &&
timeout 3 hysteria server -c /config/hysteria-config/config-443.yaml || true`;
    expect(await run(VERSIONS.hysteria, ["-c", script], "sh")).toContain(
      "server up and running",
    );
  });

  it("Xray accepts its config", async () => {
    expect(
      await run(VERSIONS.xray, [
        "run",
        "-test",
        "-config",
        "/config/xray-config/config.json",
      ]),
    ).toContain("Configuration OK");
  });

  it("ss-rust loads the exit's ACL", async () => {
    const script = `ln -s /config/exit-home-config /etc/shadowsocks &&
timeout 2 ssserver -vvv -c /etc/shadowsocks/config.json || true`;
    const output = await run(VERSIONS.ssRust, ["-c", script], "sh");
    expect(output).toContain("listening on 0.0.0.0:23456");
    for (const cidr of PRIVATE_CIDRS) expect(output).toContain(`RULE ${cidr}`);
  });
});
