import { expect, it, vi, afterEach } from "vitest";
import fs from "node:fs";
import { cycle } from "./routes/controller.ts";
import { plan, reconcile } from "./routes/routes.ts";
const peers = ["sympathy", "kratt", "lady"].map((name, i) => ({
  name,
  id: name,
  ip: ["10.91.5.143", "10.91.10.115", "10.91.195.101"][i]!,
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
it("creates three routes once and repairs one reallocated subnet", () => {
  expect(routes).toHaveLength(3);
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
        { ...routes[0]!, id: "other", network_id: "other", network },
      ]),
    ).toThrow(/Overlapping/);
});

it("moves the previous owner first and refuses circular reuse", () => {
  const changed = structuredClone(nodes);
  changed[0]!.spec.podCIDR = "10.42.1.0/24";
  changed[1]!.spec.podCIDR = "10.42.5.0/24";
  expect(plan(changed, peers, routes).map((c) => c.body.peer)).toEqual([
    "kratt",
    "sympathy",
  ]);
  changed[1]!.spec.podCIDR = "10.42.0.0/24";
  expect(() => plan(changed, peers, routes)).toThrow(/cyclic/);
});

it("refuses changed enrolment, unsafe prefixes and foreign records", () => {
  expect(() =>
    plan(
      nodes,
      peers.map((p) => ({ ...p, ip: "10.91.1.1" })),
      routes,
    ),
  ).toThrow();
  for (const network of [
    "10.42.1.0/24",
    "10.42.0.0/16",
    "10.42.256.0/24",
    "10.99.0.1/32",
  ]) {
    const changed = structuredClone(nodes);
    changed[0]!.spec.podCIDR = network;
    expect(() => plan(changed, peers, routes)).toThrow();
  }
  for (const patch of [
    { peer: "other" },
    { groups: ["All"] },
    { network: "10.99.0.1/32" },
  ])
    expect(() =>
      plan(nodes, peers, [{ ...routes[0]!, ...patch }, ...routes.slice(1)]),
    ).toThrow(/ownership/);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
it("adopts in preview and only PUTs a drifting pod route, preserving the permanent route", async () => {
  const api = {
    ...routes[0]!,
    network: "10.99.0.1/32",
    id: "api",
    network_id: "k3s-api",
  };
  const inventory = [
    api,
    ...routes.map((r) => ({ ...r, masquerade: r.peer === "lady" })),
  ];
  const request = vi.fn((url: string, options: RequestInit) =>
    Promise.resolve(
      Response.json(
        options.method === "PUT"
          ? {}
          : url.endsWith("peers")
            ? peers
            : inventory,
      ),
    ),
  );
  vi.stubGlobal("fetch", request);
  await reconcile(nodes, "test", "preview");
  expect(request.mock.calls.map((c) => c[1].method)).toEqual(["GET", "GET"]);
  await reconcile(nodes, "test", "repair");
  expect(request).toHaveBeenCalledTimes(5);
  expect(request).toHaveBeenLastCalledWith(
    expect.stringMatching(/routes\/k3s-lady$/),
    expect.objectContaining({ method: "PUT" }),
  );
});

it("preserves routes during outages or incomplete inventories", async () => {
  for (const response of [
    new Response(null, { status: 503 }),
    Response.json(routes.slice(1)),
  ]) {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json(peers))
      .mockResolvedValueOnce(response);
    vi.stubGlobal("fetch", request);
    // Each case replaces the global fetch mock.
    // oxlint-disable-next-line no-await-in-loop
    await expect(reconcile(nodes, "test", "repair")).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  }
});

it("backs off on incomplete lists and resumes watching from the fresh revision in preview", async () => {
  vi.spyOn(fs, "readFileSync").mockReturnValue("test");
  vi.stubEnv("KUBERNETES_SERVICE_HOST", "10.43.0.1");
  vi.stubEnv("APPLY", undefined);
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        items: nodes,
        metadata: { resourceVersion: "1", continue: "more" },
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({ items: nodes, metadata: { resourceVersion: "42" } }),
    )
    .mockResolvedValueOnce(Response.json(peers))
    .mockResolvedValueOnce(Response.json(routes.slice(1)))
    .mockResolvedValueOnce(Response.json({ type: "MODIFIED" }));
  vi.stubGlobal("fetch", request);
  expect(await cycle(1000)).toBe(2000);
  expect(await cycle(32000)).toBe(60000);
  expect(await cycle(60000)).toBe(1000);
  expect(request).toHaveBeenCalledTimes(6);
  expect(request).toHaveBeenLastCalledWith(
    "https://10.43.0.1/api/v1/nodes?watch=true&timeoutSeconds=30&resourceVersion=42",
    expect.objectContaining({ headers: { Authorization: "Bearer test" } }),
  );
});

it("freezes during deletion and converges after a partially applied move", () => {
  const terminating = structuredClone(nodes);
  Object.assign(terminating[0]!.metadata, {
    deletionTimestamp: "2026-01-01T00:00:00Z",
  });
  expect(() => plan(terminating, peers, routes)).toThrow(/terminating/);
  const replacement = structuredClone(nodes);
  replacement[0]!.spec.podCIDR = "10.42.1.0/24";
  replacement[1]!.spec.podCIDR = "10.42.5.0/24";
  const first = plan(replacement, peers, routes)[0]!;
  const partial = routes.map((r) =>
    r.id === first.old!.id ? Object.assign({ id: r.id }, first.body) : r,
  );
  expect(plan(replacement, peers, partial).map((c) => c.body.peer)).toEqual([
    "sympathy",
  ]);
});
