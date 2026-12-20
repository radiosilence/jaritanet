import {
  inspectCluster,
  planRoutes,
  rehearseRoutes,
} from "./netbird-routes.ts";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { z } from "zod";

const group = z.object({ id: z.string().min(1), name: z.string() });
const peer = group.extend({
  ip: z.ipv4(),
  hostname: z.string(),
  os: z.string().optional(),
  user_id: z.string(),
  connected: z.boolean(),
  network_addresses: z.array(z.object({ net_ip: z.string() })).nullish(),
  local_flags: z
    .object({
      disable_dns: z.boolean().optional(),
      disable_client_routes: z.boolean().optional(),
      disable_server_routes: z.boolean().optional(),
      disable_firewall: z.boolean().optional(),
      server_ssh_allowed: z.boolean().optional(),
    })
    .nullish(),
});
const policy = group.extend({
  enabled: z.boolean(),
  rules: z.array(
    z.object({
      enabled: z.boolean(),
      action: z.string(),
      bidirectional: z.boolean(),
      protocol: z.string(),
      ports: z.array(z.string()).nullish(),
      port_ranges: z.array(z.unknown()).nullish(),
      sources: z.array(group).nullish(),
      destinations: z.array(group).nullish(),
    }),
  ),
});
const personal = "Jaritanet devices";
const servers = "Jaritanet servers";
const hosts = new Set(["sympathy", "kratt", "lady"]);
const operators = "Jaritanet operators";
const tv = "Jaritanet TV";
const files = "Jaritanet files";
const smb = "Jaritanet SMB";
// NetBird can normalise "all" to bidirectional. Keep one policy per
// protocol so editing a rule in the dashboard never enables reverse access.
const administration = new Map([
  ["Jaritanet administration", "tcp"],
  ["Jaritanet administration udp", "udp"],
  ["Jaritanet administration icmp", "icmp"],
]);
const range = "10.91.0.0/16";

type State = Awaited<ReturnType<typeof readState>>;
type Request = (
  path: string,
  body?: unknown,
  method?: string,
) => Promise<unknown>;

export async function readState(api: Request) {
  const [account] = z
    .array(z.object({ settings: z.object({ network_range: z.string() }) }))
    .length(1)
    .parse(await api("accounts"));
  return {
    range: account.settings.network_range,
    peers: z.array(peer).parse(await api("peers")),
    groups: z
      .array(
        group.extend({
          peers: z.array(z.object({ id: z.string() })).nullable(),
        }),
      )
      .parse(await api("groups")),
    policies: z.array(policy).parse(await api("policies")),
    activeKeys: z
      .array(z.object({ valid: z.boolean() }))
      .parse(await api("setup-keys"))
      .filter((k) => k.valid).length,
    routes: z.array(z.unknown()).parse(await api("routes")).length,
    networks: z.array(z.unknown()).parse(await api("networks")).length,
  };
}

function requireSafeRange(state: State) {
  if (
    state.range !== range ||
    state.activeKeys ||
    state.routes ||
    state.networks ||
    state.peers.some((p) => !p.ip.startsWith("10.91."))
  )
    throw Error(
      "Expected only peers on " +
        range +
        " and no active setup keys, routes or Networks",
    );
}

function members(state: State, name: string) {
  const found = state.groups.filter((g) => g.name === name);
  if (found.length > 1) throw Error("Ambiguous group " + name);
  return found[0];
}

function rule(name: string, id: string) {
  return {
    name,
    enabled: true,
    action: "accept",
    bidirectional: true,
    protocol: name === personal ? "all" : "icmp",
    sources: [id],
    destinations: [id],
  };
}

// Never infer which devices to trust from All. Keep Default until the operator
// has checked the replacement policies and disabled it in the dashboard.
export async function prepare(api: Request, state: State, ids: string[]) {
  requireSafeRange(state);
  if (
    ids.length !== 2 ||
    new Set(ids).size !== 2 ||
    state.peers.length !== 2 ||
    !state.peers.every((p) => p.user_id && ids.includes(p.id))
  )
    throw Error("Specify both personal peer IDs before adding any servers");
  async function ensure(name: string) {
    const peers = name === personal ? ids : [];
    const existing = members(state, name);
    if (
      existing &&
      (existing.peers ?? [])
        .map((p) => p.id)
        .toSorted()
        .join() !== peers.toSorted().join()
    )
      throw Error("Review membership of " + name);
    const { id } =
      existing ?? group.parse(await api("groups", { name, peers }));
    if (!state.policies.some((p) => p.name === name))
      await api("policies", { name, enabled: true, rules: [rule(name, id)] });
  }
  await ensure(personal);
  await ensure(servers);
}

function singleMember(state: State, name: string) {
  const peers = members(state, name)?.peers ?? [];
  const p = state.peers.find((candidate) => candidate.id === peers[0]?.id);
  if (peers.length !== 1 || !p) throw Error("Expected one peer in " + name);
  return p;
}

function checkExtra(state: State, p: State["policies"][number]) {
  const media = p.name === smb;
  const protocol = media ? "tcp" : administration.get(p.name);
  const from = media ? tv : operators;
  const to = media ? files : servers;
  const [r] = p.rules;
  if (
    !protocol ||
    p.rules.length !== 1 ||
    !r.enabled ||
    r.action !== "accept" ||
    r.bidirectional ||
    r.protocol !== protocol ||
    r.sources?.length !== 1 ||
    r.destinations?.length !== 1 ||
    r.sources[0].id !== members(state, from)?.id ||
    r.destinations[0].id !== members(state, to)?.id
  )
    throw Error("Unexpected access for " + p.name);
  const source = singleMember(state, from);
  if (media) {
    const target = singleMember(state, files);
    if (
      !source.os?.startsWith("tvOS ") ||
      target.name !== "lady" ||
      target.user_id ||
      r.ports?.length !== 1 ||
      r.ports[0] !== "445" ||
      r.port_ranges?.length
    )
      throw Error("Expected TV to lady on TCP 445 only");
  } else if (
    !source.user_id ||
    !source.os?.startsWith("Darwin ") ||
    !members(state, personal)?.peers?.some((m) => m.id === source.id)
  ) {
    throw Error("Expected a single personal Mac as operator");
  }
}

// A TV enrolled by setup key also has an empty user_id. Only the
// validated server group is eligible to distribute cluster routes.
export function serverPeers(state: State) {
  const ids = new Set(members(state, servers)?.peers?.map((p) => p.id));
  return state.peers.filter((p) => ids.has(p.id));
}

export function check(state: State) {
  requireSafeRange(state);
  const enabled = state.policies.filter((p) => p.enabled);
  if (new Set(enabled.map((p) => p.name)).size !== enabled.length)
    throw Error("Duplicate enabled policy");
  for (const p of enabled)
    if (p.name !== personal && p.name !== servers) checkExtra(state, p);
  const media = enabled.some((p) => p.name === smb)
    ? singleMember(state, tv)
    : undefined;
  for (const name of [personal, servers]) {
    const g = members(state, name);
    const rules = enabled.find((p) => p.name === name)?.rules;
    if (!g || rules?.length !== 1)
      throw Error("Missing group or policy for " + name);
    const [r] = rules;
    if (
      !r.enabled ||
      r.action !== "accept" ||
      !r.bidirectional ||
      r.protocol !== rule(name, g.id).protocol ||
      ![r.sources, r.destinations].every(
        (side) => side?.length === 1 && side[0].id === g.id,
      )
    )
      throw Error("Unexpected access for " + name);
    const expected = state.peers.filter(
      (p) => p.id !== media?.id && Boolean(p.user_id) === (name === personal),
    );
    if (
      (name === personal && expected.length !== 2) ||
      expected.length !== (g.peers ?? []).length ||
      expected.some((p) => !g.peers?.some((m) => m.id === p.id))
    )
      throw Error("Review membership of " + name);
  }
  // --hostname sets the peer name. The OS hostname can be provider-assigned.
  const enrolled = serverPeers(state);
  if (
    new Set(enrolled.map((p) => p.name)).size !== enrolled.length ||
    enrolled.some(
      (p) =>
        !hosts.has(p.name) ||
        !p.local_flags?.disable_dns ||
        !p.local_flags.disable_client_routes ||
        !p.local_flags.disable_server_routes ||
        p.local_flags.disable_firewall !== false ||
        p.local_flags.server_ssh_allowed !== false,
    )
  )
    throw Error("Unexpected server or unsafe local settings");
  return members(state, servers)!.id;
}

/** Grant only a reviewed personal Mac. Leave disabled or narrowed rules alone. */
export async function grantOperator(
  api: Request,
  state: State,
  peerId: string,
) {
  const destination = check(state);
  const mac = state.peers.find((p) => p.id === peerId);
  if (
    !mac?.user_id ||
    !mac.os?.startsWith("Darwin ") ||
    !members(state, personal)?.peers?.some((p) => p.id === peerId)
  )
    throw Error("Select the personal Mac by peer ID");
  const existing = members(state, operators);
  if (existing && singleMember(state, operators).id !== peerId)
    throw Error("Review operator group");
  const source =
    existing ??
    group.parse(await api("groups", { name: operators, peers: [peerId] }));
  if (!existing && singleMember(await readState(api), operators).id !== peerId)
    throw Error("Unexpected operator group");
  await Promise.all(
    [...administration].map(async ([name, protocol]) => {
      if (!state.policies.some((p) => p.name === name))
        await api("policies", {
          name,
          enabled: true,
          rules: [
            {
              name,
              protocol,
              enabled: true,
              bidirectional: false,
              action: "accept",
              sources: [source.id],
              destinations: [destination],
            },
          ],
        });
    }),
  );
}

export async function enrol(
  api: Request,
  state: State,
  host: string,
  target: string,
  ssh = spawnSync,
) {
  const id = check(state);
  if (
    !hosts.has(host) ||
    state.peers.some((p) => p.name === host) ||
    !target ||
    target.startsWith("-")
  )
    throw Error("Expected a new cluster host and SSH destination");
  const key = z.object({ id: z.string().min(1), key: z.string().min(1) }).parse(
    await api("setup-keys", {
      name: "jaritanet-" + host,
      type: "one-off",
      usage_limit: 1,
      auto_groups: [id],
      expires_in: 600,
      ephemeral: false,
    }),
  );
  try {
    const result = ssh(
      "ssh",
      [
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "BatchMode=yes",
        "-T",
        target,
        'if [ "$(id -u)" = 0 ]; then exec /usr/local/sbin/jaritanet-netbird ' +
          host +
          "; else exec sudo -n /usr/local/sbin/jaritanet-netbird " +
          host +
          "; fi",
      ],
      { input: key.key + "\n", timeout: 120000 },
    );
    if (result.status !== 0)
      throw Error(
        "Enrolment failed. Inspect the host and peer list before retrying",
      );
  } finally {
    await api(
      "setup-keys/" + encodeURIComponent(key.id),
      { revoked: true, auto_groups: [id] },
      "PUT",
    );
  }
}

export async function waitForPeer(
  api: Request,
  host: string,
  attempts = 8,
): Promise<void> {
  const state = await readState(api);
  check(state);
  if (serverPeers(state).some((p) => p.name === host && p.connected)) return;
  if (attempts <= 1)
    throw Error("Peer not connected. Inspect the account before retrying");
  await delay(2000);
  return waitForPeer(api, host, attempts - 1);
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (
    ![
      "audit",
      "prepare",
      "check",
      "enrol",
      "operator",
      "routes",
      "rehearse",
    ].includes(action)
  )
    throw Error(
      "Use audit, routes, rehearse, prepare <id> <id>, check, operator <mac-peer-id> or enrol <host> <ssh-target>",
    );
  const token = execFileSync(
    "op",
    ["read", "op://Private/Jaritanet NetBird API/credential"],
    { encoding: "utf8" },
  ).trim();
  const api: Request = async (path, body, method) => {
    const response = await fetch("https://bird.blit.cc/api/" + path, {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      method: method ?? (body ? "POST" : "GET"),
      headers: {
        Authorization: "Token " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok)
      throw Error("NetBird " + path + " returned " + response.status);
    if (method === "DELETE") return;
    return response.json();
  };
  const state = await readState(api);
  if (action === "audit") {
    process.stdout.write(
      JSON.stringify(
        {
          ...state,
          peers: state.peers.map(({ user_id, ...p }) => ({
            ...p,
            personal: Boolean(user_id),
          })),
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }
  if (action === "routes" || action === "rehearse") {
    const groupId = check(state);
    const plan = planRoutes(inspectCluster(), serverPeers(state), groupId);
    if (action === "rehearse") {
      await rehearseRoutes(plan, api);
      check(await readState(api));
      process.stdout.write("Disabled routes verified and removed\n");
      return;
    }
    process.stdout.write(JSON.stringify(plan, null, 2) + "\n");
    return;
  }
  if (action === "operator") {
    await grantOperator(api, state, args[0]);
    check(await readState(api));
    return;
  }
  if (action === "prepare") return prepare(api, state, args);
  if (action === "enrol") {
    await enrol(api, state, args[0], args[1]);
    // The local interface comes up before management reports the peer online.
    await waitForPeer(api, args[0]);
    return;
  }
  check(state);
  process.stdout.write(
    "Account ready. Enrolled servers\n" +
      serverPeers(state)
        .map((p) => [p.name, p.ip, p.connected].join(" "))
        .join("\n") +
      "\n",
  );
}

if (import.meta.main)
  main().catch((error: unknown) => {
    process.stderr.write(
      (error instanceof Error &&
      !(error instanceof z.ZodError) &&
      !("cmd" in error)
        ? error.message
        : "Check the personal API credential and NetBird response schema") +
        "\n",
    );
    process.exitCode = 1;
  });
