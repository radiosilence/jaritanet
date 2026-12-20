import { execFileSync } from "node:child_process";
import { z } from "zod";

// Only for a disposable source-preservation test. Never derive the actual
// destination prefix from production IPs or copy a Kubernetes CIDR here.
const testPrefix = "10.98.0.";
const pool = testPrefix + "0/24";
const nodeSchema = z.object({
  metadata: z.object({
    name: z.string(),
    labels: z.object({ "kubernetes.io/hostname": z.string() }),
  }),
  spec: z.object({ podCIDR: z.string() }),
  status: z.object({
    conditions: z.array(z.object({ type: z.string(), status: z.string() })),
  }),
});
type Peer = { id: string; name: string; ip: string; connected: boolean };
type Host = { name: string; podCIDR: string; ip: string; mtu: number };

export function planRoutes(nodes: Host[], peers: Peer[], group: string) {
  if (nodes.length < 2 || nodes.length !== peers.length || !group)
    throw Error("Need one server peer per cluster node");
  const unique = (items: string[]) => new Set(items).size === nodes.length;
  if (
    ![
      nodes.map((n) => n.name),
      nodes.map((n) => n.podCIDR),
      nodes.map((n) => n.ip),
      peers.map((p) => p.id),
    ].every(unique)
  )
    throw Error("Duplicate node, pod range or peer");
  return nodes.map((node) => {
    const peer = peers.find((p) => p.name === node.name);
    if (!peer?.connected || peer.ip !== node.ip || node.mtu !== 1280)
      throw Error("Check peer identity, connectivity and MTU on " + node.name);
    const subnet = node.podCIDR.split(".")[2];
    if (
      !/^10\.42\.\d{1,3}\.0\/24$/.test(node.podCIDR) ||
      Number(subnet) > 253 ||
      String(Number(subnet)) !== subnet
    )
      throw Error("Unsupported pod range on " + node.name);
    return {
      node: node.name,
      production: node.podCIDR,
      peerIP: peer.ip,
      route: {
        network_id: "test-" + subnet,
        network: testPrefix + (Number(subnet) + 1) + "/32",
        description: "Disposable test for " + node.name,
        peer: peer.id,
        groups: [group],
        metric: 100,
        masquerade: false,
        keep_route: false,
        enabled: false,
      },
    };
  });
}

// Read the network namespace on every node, including the NATed home server.
// This is an operator check only. Never wait for it in the Pulumi boot graph.
export function inspectCluster() {
  const k = (...args: string[]) =>
    execFileSync(
      "kubectl",
      [
        "--context",
        process.env.KUBE_CONTEXT ?? "jaritanet",
        "--request-timeout=15s",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  const { items } = z
    .object({ items: z.array(nodeSchema) })
    .parse(JSON.parse(k("get", "nodes", "-o", "json")));
  return items.map(({ metadata, spec, status }) => {
    const name = metadata.labels["kubernetes.io/hostname"];
    if (
      !status.conditions.some((c) => c.type === "Ready" && c.status === "True")
    )
      throw Error(name + " is not Ready");
    const pod = k(
      "-n",
      "kube-system",
      "get",
      "pods",
      "-l",
      "k8s-app=cilium",
      "--field-selector",
      "spec.nodeName=" + metadata.name + ",status.phase=Running",
      "-o",
      "jsonpath={.items[0].metadata.name}",
    );
    const result = k(
      "-n",
      "kube-system",
      "exec",
      pod,
      "-c",
      "cilium-agent",
      "--",
      "sh",
      "-ec",
      `
      covering=$(ip -4 route show table all match "$1")
      inside=$(ip -4 route show table all root "$1")
      if [ -n "$inside" ] || printf '%s\\n' "$covering" | grep -qvE '^(default |local default dev lo table 2004 |$)'; then
        echo "Test pool overlaps a host route on $3" >&2
        exit 1
      fi
      ip -4 route show dev cilium_host | awk -v cidr="$2" '$1 == cidr {found=1} END {exit !found}'
      ip -j -4 addr show dev wt0`,
      "sh",
      pool,
      spec.podCIDR,
      name,
    );
    const [device] = z
      .array(
        z.object({
          mtu: z.number(),
          addr_info: z
            .array(z.object({ local: z.ipv4(), prefixlen: z.literal(16) }))
            .length(1),
        }),
      )
      .length(1)
      .parse(JSON.parse(result));
    return {
      name,
      podCIDR: spec.podCIDR,
      ip: device.addr_info[0].local,
      mtu: device.mtu,
    };
  });
}

// Exercise the pinned management API without distributing a route. Only
// remove records whose IDs were returned by this invocation's POSTs.
export async function rehearseRoutes(
  plan: ReturnType<typeof planRoutes>,
  api: (path: string, body?: unknown, method?: string) => Promise<unknown>,
) {
  const paths: string[] = [];
  let failure: unknown;
  try {
    for (const { route } of plan) {
      const body = { ...route, enabled: false, masquerade: false };
      const { id } = z
        .object({ id: z.string().regex(/^[a-zA-Z0-9_-]+$/) })
        .parse(await api("routes", body));
      const path = "routes/" + id;
      paths.push(path);
      const saved = z.object({
        network: z.literal(body.network),
        peer: z.literal(body.peer),
        groups: z.tuple([z.literal(body.groups[0])]),
        enabled: z.literal(false),
        masquerade: z.literal(false),
      });
      saved.parse(await api(path));
    }
  } catch (error) {
    failure = error;
  }
  const results = await Promise.allSettled(
    paths.map((path) => api(path, undefined, "DELETE")),
  );
  if (
    results.some((r) => r.status === "rejected") ||
    z.array(z.unknown()).parse(await api("routes")).length
  )
    throw Error(
      "Routes remain or cleanup failed. Audit NetBird before retrying.",
    );
  if (failure) throw failure;
}
