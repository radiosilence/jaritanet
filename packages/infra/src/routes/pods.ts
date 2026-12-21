// The same enrolled hosts are allowed through the host prerouting guard.
export const servers = {
  sympathy: "10.91.5.143",
  lady: "10.91.195.101",
  kratt: "10.91.10.115",
};

export type NodeInfo = {
  metadata: { name: string; deletionTimestamp?: string };
  spec: { podCIDR?: string };
  status: { addresses: { type: string; address: string }[] };
};
export function only<T>(items: T[], what: string) {
  if (items.length !== 1) throw new Error("Expected exactly one " + what);
  return items[0]!;
}

export const podRange = /^10\.42\.(0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])\.0\/24$/;

/** Project a complete Node list into provider-independent subnet assignments. */
export function podRoutes(nodes: NodeInfo[]) {
  const assignments = Object.entries(servers).map(([name, address]) => {
    const node = only(
      nodes.filter((n) => n.metadata.name === name),
      name + " node",
    );
    const ip = only(
      node.status.addresses.filter((a) => a.type === "InternalIP"),
      name + " InternalIP",
    ).address;
    if (
      node.metadata.deletionTimestamp ||
      ip !== (name === "sympathy" ? "10.99.0.1" : address)
    )
      throw new Error("Untrusted or terminating node " + name);
    const network = node.spec.podCIDR;
    if (!network || !podRange.test(network))
      throw new Error("Unexpected pod CIDR on " + name);
    return { name, network, address };
  });
  if (
    nodes.length !== assignments.length ||
    new Set(assignments.map((a) => a.network)).size !== assignments.length
  )
    throw new Error("Unexpected cluster membership or duplicate subnet");
  return assignments;
}
