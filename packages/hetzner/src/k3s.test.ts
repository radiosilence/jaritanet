import * as command from "@pulumi/command";
import * as hcloud from "@pulumi/hcloud";
import * as pulumi from "@pulumi/pulumi";
import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { K3sConfSchema } from "./k3s.schemas.ts";
import {
  certificateAuthority,
  createK3s,
  createK3sAgent,
  gatewayNodeIp,
  readK3sAgentToken,
  renderKubeconfig,
} from "./k3s.ts";

// Shape and ordering as k3s writes it, with the base64 truncated. The `default`
// on the `client-certificate-data` line is the accident the anchors exist for.
const RAW = `apiVersion: v1
clusters:
- cluster:
    certificate-authority-data: LS0tCmRlZmF1bHQK
    server: https://127.0.0.1:6443
  name: default
contexts:
- context:
    cluster: default
    user: default
  name: default
current-context: default
kind: Config
preferences: {}
users:
- name: default
  user:
    client-certificate-data: ZGVmYXVsdAo=default
    client-key-data: a2V5Cg==
`;

describe("certificateAuthority", () => {
  it("finds the cluster's own certificate and no client's", () => {
    expect(certificateAuthority(RAW)).toBe("LS0tCmRlZmF1bHQK");
  });

  it("fails rather than leave nothing to compare", () => {
    expect(() => certificateAuthority("kind: Config")).toThrow(
      /no certificate authority/,
    );
  });
});

describe("renderKubeconfig", () => {
  const rendered = renderKubeconfig(RAW, "gateway.example.ts.net", "jaritanet");

  it("points the server at the name the certificate covers", () => {
    expect(rendered).toContain("server: https://gateway.example.ts.net:6443");
    expect(rendered).not.toContain("127.0.0.1");
  });

  it("renames all six of cluster, context and user", () => {
    expect(rendered.match(/jaritanet$/gm)).toHaveLength(6);
    expect(rendered).not.toMatch(/^\s*-?\s*(name|cluster|user):\s*default$/m);
    expect(rendered).toContain("current-context: jaritanet");
  });

  it("leaves certificate data alone", () => {
    expect(rendered).toContain("certificate-authority-data: LS0tCmRlZmF1bHQK");
    expect(rendered).toContain("client-certificate-data: ZGVmYXVsdAo=default");
  });
});

describe("gatewayNodeIp", () => {
  const ip = "10.99.0.1";

  it("boots from jnet0 when enrolment is unavailable", () => {
    const script = gatewayNodeIp(ip);
    expect(
      execFileSync(
        "bash",
        [
          "-ec",
          `
      ip() { echo '60: jnet0 inet 10.99.0.1/32 scope global jnet0'; }
      ${script}
      printf '%s' "$NODE_IP"
    `,
        ],
        { encoding: "utf8" },
      ),
    ).toBe(ip);
  });

  it("stops before rewriting the configuration if the host address is missing", () => {
    const script = gatewayNodeIp(ip);
    expect(() =>
      execFileSync(
        "bash",
        [
          "-ec",
          `
      ip() { echo '60: jnet0 inet 10.99.0.10/32 scope global jnet0'; }
      ${script}
    `,
        ],
        { stdio: "pipe" },
      ),
    ).toThrow(/absent from jnet0/);
  });
});

it("reads the kubeconfig without printing it, whatever makes it read again", async () => {
  await pulumi.runtime.setMocks({
    call: (args) => args.inputs,
    newResource: ({ inputs, name }) => ({
      id: name,
      state: { ...inputs, stdout: RAW },
    }),
  });
  const reads: pulumi.ResourceTransformationArgs[] = [];
  await pulumi.runtime.runInPulumiStack(async () => {
    pulumi.runtime.registerStackTransformation((resource) => {
      if (resource.name === "k3s-kubeconfig") reads.push(resource);
      return undefined;
    });
    createK3s(
      {
        host: pulumi.output("192.0.2.1"),
        hostKey: "ssh-ed25519 AAAA",
        privateKey: pulumi.output("test"),
        user: "root",
      },
      new hcloud.Server("server", { serverType: "test" }),
      K3sConfSchema.parse({ gatewayAddress: "10.99.0.1" }),
      "192.0.2.1",
    );
  });

  expect(reads).toHaveLength(1);
  expect(reads[0]?.props).toMatchObject({ logging: "none" });
  // An update would take the ignored arguments from the state.
  expect(reads[0]?.opts).toMatchObject({
    ignoreChanges: ["connection", "logging"],
    // The command's own class adds the triggers.
    replaceOnChanges: ["*", "triggers[*]"],
  });
});

describe("the agents' secrets", () => {
  const token = "K10-test-token";
  const nodePassword = "test-node-password";

  it("stay out of what a deploy prints", async () => {
    const resources: pulumi.runtime.MockResourceArgs[] = [];
    await pulumi.runtime.setMocks({
      call: (args) => args.inputs,
      newResource: (args) => {
        resources.push(args);
        return { id: args.name, state: { ...args.inputs, stdout: token } };
      },
    });
    await pulumi.runtime.runInPulumiStack(async () => {
      const connection = {
        host: pulumi.output("192.0.2.1"),
        hostKey: "ssh-ed25519 AAAA",
        privateKey: pulumi.output("test"),
        user: "root",
      };
      const server = new command.local.Command("server", { create: "true" });
      createK3sAgent(
        "test",
        connection,
        server,
        K3sConfSchema.parse({ gatewayAddress: "10.99.0.1" }),
        {
          nodePassword,
          token: readK3sAgentToken(connection, server, server),
          url: "https://192.0.2.1:6443",
        },
        [],
      );
    });

    const inputs = (name: string) =>
      resources.find((resource) => resource.name === name)?.inputs;
    await vi.waitFor(() => expect(inputs("test-k3s-agent")).toBeDefined());
    expect(inputs("k3s-agent-token")).toMatchObject({ logging: "none" });

    const { stdin, ...printable } = inputs("test-k3s-agent");
    // The envelope Pulumi puts a secret in.
    expect(stdin).toMatchObject({ value: `${token}\n${nodePassword}\n` });
    expect(JSON.stringify(printable)).not.toContain(token);
    expect(JSON.stringify(printable)).not.toContain(nodePassword);
  });
});
