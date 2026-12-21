import { expect, it } from "vitest";
import { plan } from "../../../mise-tasks/netbird/rebuild-routes.ts";
const peers = ["sympathy", "kratt", "lady"].map((name, i) => ({
  name,
  id: name,
  ip: "10.91.0." + (i + 1),
  groups: [{ name: "Jaritanet servers", id: "servers" }],
}));
const nodes = peers.map(({ name, ip }, i) => ({
  metadata: { name },
  spec: { podCIDR: "10.42." + i + ".0/24" },
  status: {
    addresses: [{ type: "InternalIP", address: i ? ip : "10.99.0.1" }],
  },
}));
const routes = Array.from(plan(nodes, peers, []), ({ body }) => ({
  ...body,
  id: body.network_id,
}));
it("creates four routes once and repairs one reallocated subnet", () => {
  expect(routes).toHaveLength(4);
  expect(plan(nodes, peers, routes)).toEqual([]);
  const changed = structuredClone(nodes);
  changed[2]!.spec.podCIDR = "10.42.4.0/24";
  expect(plan(changed, peers, routes)).toMatchObject([
    {
      old: { id: "k3s-lady" },
      body: { network: "10.42.4.0/24", masquerade: false, groups: ["servers"] },
    },
  ]);
});
it("rejects missing nodes, ambiguous peers and conflicting prefixes before writing", () => {
  expect(() => plan(nodes.slice(1), peers, routes)).toThrow();
  expect(() => plan(nodes, [...peers, peers[0]!], routes)).toThrow();
  for (const network of ["10.42.0.0/16", "10.42.1.128/25"])
    expect(() =>
      plan(nodes, peers, [
        ...routes,
        { ...routes[0]!, network_id: "other", network },
      ]),
    ).toThrow(/Overlapping/);
});
