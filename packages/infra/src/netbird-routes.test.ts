import { expect, it } from "vitest";
import { planRoutes, rehearseRoutes } from "./netbird-routes.ts";

const nodes = ["sympathy", "lady", "kratt"].map((name, i) => ({
  name,
  ip: "10.91.1." + (i + 1),
  mtu: 1280,
  podCIDR: "10.42." + i + ".0/24",
}));
const peers = nodes
  .map((n) => ({ ...n, id: "peer-" + n.name, connected: true }))
  .toReversed();

it("maps discovered host addresses to disabled test /32s only", () => {
  const plan = planRoutes(nodes, peers, "servers");
  expect(plan.map((p) => p.route.network)).toEqual([
    "10.98.0.1/32",
    "10.98.0.2/32",
    "10.98.0.3/32",
  ]);
  for (const { node, route } of plan)
    expect(route).toMatchObject({
      enabled: false,
      masquerade: false,
      peer: "peer-" + node,
      groups: ["servers"],
    });
});

it("refuses ambiguous, disconnected or mismatched cluster state", () => {
  for (const patch of [
    { ip: "10.91.99.99" },
    { mtu: 1500 },
    { podCIDR: nodes[1].podCIDR },
    { podCIDR: "10.43.1.0/24" },
    { podCIDR: "10.42.254.0/24" },
  ])
    expect(() =>
      planRoutes(
        [{ ...nodes[0], ...patch }, ...nodes.slice(1)],
        peers,
        "servers",
      ),
    ).toThrow();
  expect(() => planRoutes(nodes, peers.slice(1), "servers")).toThrow();
  expect(() =>
    planRoutes(
      nodes,
      peers.map((p) => ({ ...p, connected: false })),
      "servers",
    ),
  ).toThrow();
});

it("cleans up only its own disabled routes even on a bad readback", async () => {
  const plan = planRoutes(nodes, peers, "servers");
  const removed: string[] = [];
  let created = 0;
  await expect(
    rehearseRoutes(plan, async (path, body, method) => {
      if (method === "DELETE") return removed.push(path);
      if (body) {
        expect(body).toMatchObject({ enabled: false, masquerade: false });
        return { id: String(++created) };
      }
      if (path === "routes") return [];
      return { ...plan[0].route, enabled: path === "routes/2" };
    }),
  ).rejects.toThrow();
  expect(removed).toEqual(["routes/1", "routes/2"]);
});
