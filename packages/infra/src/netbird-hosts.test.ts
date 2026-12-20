import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { check, prepare, enrol, waitForPeer } from "./netbird-hosts.ts";

function fixture() {
  const peers = ["laptop", "phone"].map((id) => ({
    id,
    name: id,
    hostname: id,
    user_id: "owner",
    ip: "10.91.1.1",
    connected: true,
  }));
  const groups = ["Jaritanet devices", "Jaritanet servers"].map((name, i) => ({
    name,
    id: String(i),
    peers: i ? [] : peers,
  }));
  const policies = groups.map((g, i) => ({
    ...g,
    enabled: true,
    rules: [
      {
        enabled: true,
        action: "accept",
        bidirectional: true,
        protocol: i ? "icmp" : "all",
        sources: [g],
        destinations: [g],
      },
    ],
  }));
  return {
    range: "10.91.0.0/16",
    peers,
    groups,
    policies,
    networks: 0,
    activeKeys: 0,
    routes: 0,
  };
}

it("admits only the isolated ICMP policy and both personal peers", () => {
  const state = fixture();
  expect(check(state)).toBe("1");
  for (const drift of [
    { range: "100.91.0.0/16" },
    { routes: 1 },
    { activeKeys: 1 },
    { networks: 1 },
    {
      policies: [...state.policies, { ...state.policies[0], name: "Default" }],
    },
  ]) {
    expect(() => check({ ...state, ...drift })).toThrow();
  }
  state.policies[1].rules[0].sources.push(state.groups[0]);
  expect(() => check(state)).toThrow();
});

it("requires explicit personal peer IDs and leaves a prepared account untouched", async () => {
  const api = vi.fn();
  const state = fixture();
  await expect(prepare(api, state, ["phone", "unknown"])).rejects.toThrow();
  await prepare(api, state, ["phone", "laptop"]);
  expect(api).not.toHaveBeenCalled();
});

it("does not mint keys for unreviewed peers or permissive policies", async () => {
  const api = vi.fn();
  const state = fixture();
  await expect(enrol(api, state, "other", "target")).rejects.toThrow();
  state.policies[1].rules[0].protocol = "all";
  await expect(enrol(api, state, "lady", "target")).rejects.toThrow();
  expect(api).not.toHaveBeenCalled();
});

it("creates only two isolated groups and policies while leaving Default intact", async () => {
  const api = vi.fn(async (_path: string, body: unknown) => ({
    id: "test",
    ...(body as object),
  }));
  await prepare(api, { ...fixture(), groups: [], policies: [] }, [
    "phone",
    "laptop",
  ]);
  expect(api.mock.calls.map(([path]) => path)).toEqual([
    "groups",
    "policies",
    "groups",
    "policies",
  ]);
  expect(api.mock.calls[2][1]).toEqual({
    name: "Jaritanet servers",
    peers: [],
  });
  expect(api.mock.calls[3][1]).toMatchObject({
    rules: [{ protocol: "icmp", sources: ["test"], destinations: ["test"] }],
  });
});

it("revokes the one-off key even on SSH failure, passing it only over stdin", async () => {
  const api = vi.fn().mockResolvedValue({ id: "k", key: "example-key" });
  const ssh = vi.fn().mockReturnValue({ status: 1 });
  await expect(enrol(api, fixture(), "lady", "jc@lady", ssh)).rejects.toThrow(
    "Enrolment failed",
  );
  expect(api).toHaveBeenCalledWith(
    "setup-keys",
    expect.objectContaining({
      type: "one-off",
      usage_limit: 1,
      auto_groups: ["1"],
      expires_in: 600,
    }),
  );
  expect(ssh.mock.calls[0][1].join(" ")).not.toContain("example-key");
  expect(ssh.mock.calls[0][2].input).toBe("example-key\n");
  expect(api).toHaveBeenLastCalledWith(
    "setup-keys/k",
    { revoked: true, auto_groups: ["1"] },
    "PUT",
  );
});

it("accepts Cilium's local default but refuses a covering or nested route", () => {
  const script = readFileSync(
    new URL("../scripts/install-netbird.sh", import.meta.url),
    "utf8",
  );
  const guard = script.slice(
    script.indexOf("if ip link"),
    script.indexOf("if ! systemctl"),
  );
  const run = (cover: string, inside: string) =>
    execFileSync(
      "sh",
      [
        "-ec",
        `
    ip() {
      case "$*" in
        "link show wt0") return 1 ;;
        *match*) echo "local default dev lo table 2004 proto kernel scope host"
                 echo "default via 172.31.1.1 dev eth0"
                 echo "$COVER" ;;
        *root*) echo "$INSIDE" ;;
        *) exit 2 ;;
      esac
    }
    ${guard}`,
      ],
      { env: { COVER: cover, INSIDE: inside } },
    );
  expect(() => run("", "")).not.toThrow();
  expect(() => run("10.0.0.0/8 dev bridge", "")).toThrow();
  expect(() => run("", "10.91.1.0/24 dev lan")).toThrow();
});

it("parses both the seed installer and its nested enrolment helper", () => {
  const script = readFileSync(
    new URL("../scripts/install-netbird.sh", import.meta.url),
    "utf8",
  );
  const helper = script.split("<<'ENROL'\n")[1].split("\nENROL\n")[0];
  for (const input of [script, helper]) execFileSync("sh", ["-n"], { input });
  for (const flag of [
    "--disable-dns",
    "--disable-client-routes",
    "--disable-server-routes",
    "--allow-server-ssh=false",
    "--setup-key-file",
  ])
    expect(helper).toContain(flag);
});

it("waits for kratt by its peer name even with a provider hostname", async () => {
  const state = fixture();
  const server = {
    id: "remote",
    name: "kratt",
    hostname: "s67511",
    user_id: "",
    ip: "10.91.1.3",
    connected: false,
    local_flags: {
      disable_dns: true,
      disable_client_routes: true,
      disable_server_routes: true,
      disable_firewall: false,
      server_ssh_allowed: false,
    },
  };
  state.groups[1].peers.push(server);
  const api = async (path: string) =>
    ({
      accounts: [{ settings: { network_range: state.range } }],
      peers: [...state.peers, server],
      groups: state.groups,
      policies: state.policies,
      routes: [],
      networks: [],
      "setup-keys": [],
    })[path];
  vi.useFakeTimers();
  try {
    const pending = waitForPeer(api, "kratt", 2);
    await vi.advanceTimersByTimeAsync(1000);
    server.connected = true;
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    server.local_flags.disable_dns = false;
    await expect(waitForPeer(api, "kratt", 1)).rejects.toThrow("unsafe");
  } finally {
    vi.useRealTimers();
  }
});
