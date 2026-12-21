import { BlockList, isIPv4 } from "node:net";

import { only, podRange, podRoutes, type NodeInfo } from "./pods.ts";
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
  peer_groups?: string[];
  access_control_groups?: string[];
};

function subnet(network: string) {
  const [address, bits] = network.split("/");
  if (
    !address ||
    !isIPv4(address) ||
    !/^\d+$/.test(bits ?? "") ||
    network !== address + "/" + bits
  )
    throw new Error("Invalid route prefix");
  const block = new BlockList();
  block.addSubnet(address, Number(bits));
  return { address, block };
}

export function plan(nodes: NodeInfo[], peers: Peer[], routes: Route[]) {
  const assignments = podRoutes(nodes);
  const group = "Jaritanet servers";
  const members = peers.filter((p) => p.groups.some((g) => g.name === group));
  const targets = assignments.map(({ name, network, address }) => {
    const peer = only(
      members.filter((p) => p.name === name),
      name + " server peer",
    );
    const id = only(
      peer.groups.filter((g) => g.name === group),
      group,
    ).id;
    if (!id || !peer.id || peer.ip !== address)
      throw new Error("Unexpected enrolment for " + name);
    const body = {
      peer: peer.id,
      groups: [id],
      description: "Jaritanet " + name,
      enabled: true,
      masquerade: false,
      metric: 100,
      keep_route: false,
      skip_auto_apply: false,
      network_id: "k3s-" + name,
      network,
    };
    const matches = routes.filter((r) => r.network_id === body.network_id);
    const old = matches.length ? only(matches, body.network_id) : undefined;
    if (
      old &&
      (!old.id ||
        old.id === "." ||
        old.id === ".." ||
        !podRange.test(old.network) ||
        old.peer !== body.peer ||
        old.groups.length !== 1 ||
        old.groups[0] !== id ||
        old.peer_groups?.length ||
        old.access_control_groups?.length)
    )
      throw new Error("Check route ownership for " + body.network_id);
    return { old, body };
  });
  if (
    members.length !== targets.length ||
    new Set(targets.map((t) => t.body.groups[0])).size !== 1 ||
    new Set(targets.map((t) => t.body.peer)).size !== targets.length ||
    new Set(routes.map((r) => r.id)).size !== routes.length
  )
    throw new Error("Ambiguous NetBird inventory");

  // Move a previous owner to its new subnet before reusing the old one.
  // Never delete a working route to break a cycle.
  const pending = [...targets];
  const changes: typeof pending = [];
  while (pending.length) {
    const index = pending.findIndex(({ old, body }) => {
      const desired = subnet(body.network);
      return !routes.some((r) => {
        if (
          r === old ||
          changes.some((c) => c.old === r) ||
          !r.network ||
          r.network.includes(":")
        )
          return false;
        const other = subnet(r.network);
        return (
          other.block.check(desired.address) ||
          desired.block.check(other.address)
        );
      });
    });
    if (index < 0) throw new Error("Overlapping routes or cyclic subnet reuse");
    changes.push(pending.splice(index, 1)[0]!);
  }
  return changes.filter(
    ({ old, body }) =>
      !old ||
      old.network !== body.network ||
      !old.enabled ||
      old.masquerade ||
      old.skip_auto_apply,
  );
}

export async function reconcile(
  nodes: NodeInfo[],
  token: string,
  mode: "preview" | "repair" | "recover",
  host = "bird.blit.cc",
) {
  async function api(path: string, method = "GET", body?: unknown) {
    const res = await fetch("https://" + host + "/api/" + path, {
      method,
      signal: AbortSignal.timeout(10000),
      redirect: "error",
      headers: {
        Authorization: "Token " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok || res.status === 206)
      throw new Error(method + " " + path + " returned " + res.status);
    if (method === "GET") return res.json();
    await res.body?.cancel();
  }
  const changes = plan(
    nodes,
    (await api("peers")) as Peer[],
    (await api("routes")) as Route[],
  );
  if (!changes.length) process.stdout.write("All pod routes match.\n");
  if (mode === "repair" && changes.some((c) => !c.old))
    throw new Error(
      "Missing pod route, check inventory and run manual recovery",
    );
  for (const { old, body } of changes) {
    process.stdout.write(
      [
        body.network_id,
        old?.network ?? "create",
        "->",
        body.network,
        "enabled, no masquerade\n",
      ].join(" "),
    );
    if (mode !== "preview")
      // Apply moves in dependency order.
      // oxlint-disable-next-line no-await-in-loop
      await api(
        old ? "routes/" + encodeURIComponent(old.id) : "routes",
        old ? "PUT" : "POST",
        body,
      );
  }
  if (changes.length && mode === "preview")
    process.stdout.write("Preview only. No writes.\n");
}
