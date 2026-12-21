#!/usr/bin/env node
//MISE description="Preview NetBird cluster routes or reconcile with --apply (#2055)"
// Temporary until https://github.com/radiosilence/jaritanet/issues/2055
import { execFileSync } from "node:child_process";
import { BlockList } from "node:net";

type NodeInfo = {
  metadata: { name: string };
  spec: { podCIDR: string };
  status: { addresses: { type: string; address: string }[] };
};
type Peer = {
  id: string;
  name: string;
  ip: string;
  groups: { id: string; name: string }[];
};
type Route = {
  id: string;
  network: string;
  network_id: string;
  peer: string;
  groups: string[];
  enabled: boolean;
  masquerade: boolean;
  skip_auto_apply: boolean;
};

function only<T>(items: T[], what: string) {
  if (items.length !== 1) throw new Error("Expected exactly one " + what);
  return items[0]!;
}

export function plan(nodes: NodeInfo[], peers: Peer[], routes: Route[]) {
  const group = "Jaritanet servers";
  const servers = peers.filter((p) => p.groups.some((g) => g.name === group));
  const targets = [];
  for (const name of ["sympathy", "lady", "kratt"]) {
    const node = only(
      nodes.filter((n) => n.metadata.name === name),
      name + " node",
    );
    const peer = only(
      servers.filter((p) => p.name === name),
      name + " server peer",
    );
    const id = only(
      peer.groups.filter((g) => g.name === group),
      group,
    ).id;
    const ip = only(
      node.status.addresses.filter((a) => a.type === "InternalIP"),
      name + " InternalIP",
    ).address;
    if (ip !== (name === "sympathy" ? "10.99.0.1" : peer.ip))
      throw new Error("Unexpected InternalIP on " + name);
    const network = node.spec.podCIDR;
    if (!/^10\.42\.(0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])\.0\/24$/.test(network))
      throw new Error("Unexpected pod CIDR on " + name);
    const base = {
      peer: peer.id,
      groups: [id],
      description: "Jaritanet " + name,
      enabled: true,
      masquerade: false,
      metric: 100,
      keep_route: false,
      skip_auto_apply: false,
    };
    targets.push({ ...base, network_id: "k3s-" + name, network });
    if (name === "sympathy")
      targets.push({ ...base, network_id: "k3s-api", network: ip + "/32" });
  }
  if (
    nodes.length !== 3 ||
    servers.length !== 3 ||
    new Set(targets.map((t) => t.network)).size !== targets.length ||
    new Set(targets.map((t) => t.groups[0])).size !== 1
  )
    throw new Error("Unexpected cluster membership or duplicate subnet");
  return targets.flatMap((body) => {
    const matches = routes.filter((r) => r.network_id === body.network_id);
    const old = matches.length ? only(matches, body.network_id) : undefined;
    const conflicts = new BlockList();
    for (const r of routes) {
      if (r === old || !r.network || r.network.includes(":")) continue;
      const [addr, prefix] = r.network.split("/");
      conflicts.addSubnet(addr!, Number(prefix));
      const [dest, bits] = body.network.split("/");
      const wanted = new BlockList();
      wanted.addSubnet(dest!, Number(bits));
      if (conflicts.check(dest!) || wanted.check(addr!))
        throw new Error("Overlapping route for " + body.network_id);
    }
    if (
      old &&
      (old.peer !== body.peer ||
        old.groups.length !== 1 ||
        old.groups[0] !== body.groups[0])
    )
      throw new Error("Check route ownership for " + body.network_id);
    if (
      old &&
      old.network === body.network &&
      old.enabled &&
      !old.masquerade &&
      !old.skip_auto_apply
    )
      return [];
    return [{ old, body }];
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--apply"))
    throw new Error("Expected no arguments or --apply");
  let token = process.env.NB_PAT;
  if (!token && process.stdin.isTTY) {
    process.stderr.write(
      "Create a personal access token under User settings at https://bird.blit.cc\n",
    );
    token = execFileSync(
      "bash",
      [
        "-c",
        'read -rsp "NetBird personal access token: " pat && printf %s "$pat"',
      ],
      {
        encoding: "utf8",
        stdio: ["inherit", "pipe", "inherit"],
      },
    );
    process.stderr.write("\n");
  }
  delete process.env.NB_PAT;
  if (!token) throw new Error("Missing NB_PAT");
  async function api(path: string, method = "GET", body?: unknown) {
    const res = await fetch("https://bird.blit.cc/api/" + path, {
      method,
      redirect: "error",
      headers: {
        Authorization: "Token " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok)
      throw new Error(method + " " + path + " returned " + res.status);
    if (method === "GET") return res.json();
  }
  const nodes = JSON.parse(
    execFileSync(
      "kubectl",
      ["--context", "jaritanet", "get", "nodes", "-o", "json"],
      { encoding: "utf8" },
    ),
  ).items;
  const changes = plan(
    nodes,
    (await api("peers")) as Peer[],
    (await api("routes")) as Route[],
  );
  if (!changes.length) process.stdout.write("All four NetBird routes match.\n");
  for (const { old, body } of changes) {
    process.stdout.write(
      [
        body.network_id,
        old?.network ?? "create",
        "->",
        body.network,
        "enabled, no masquerade",
      ].join(" ") + "\n",
    );
    if (args.length)
      // Stop on the first failed write so a retry can re-plan from live state.
      // oxlint-disable-next-line no-await-in-loop
      await api(
        old ? "routes/" + encodeURIComponent(old.id) : "routes",
        old ? "PUT" : "POST",
        body,
      );
  }
  if (changes.length && !args.length)
    process.stdout.write("Preview only. Use --apply to write.\n");
}
