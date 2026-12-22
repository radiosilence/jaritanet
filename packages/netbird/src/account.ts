/** Who is on the mesh and what they can reach. */

/**
 * Each group's peers, by the name they enrolled with. `null` leaves the members
 * as they are in the dashboard, which is where personal devices are managed:
 * they come and go, and this repository is public.
 */
export const groups = {
  "Jaritanet servers": ["sympathy", "kratt", "lady"],
  "Jaritanet control plane": ["sympathy"],
  "Jaritanet agents": ["kratt", "lady"],
  "Jaritanet VPN entries": ["sympathy", "kratt"],
  "Jaritanet files": ["lady"],
  "Jaritanet devices": null,
  "Jaritanet operators": null,
  "Jaritanet TV": null,
};
type GroupName = keyof typeof groups;

type Policy = {
  from: GroupName | "All";
  to: GroupName | "All";
  protocol: "all" | "icmp" | "tcp" | "udp";
  ports?: string[];
  /** Whether `to` may also open connections to `from`. */
  bidirectional: boolean;
  /** True unless given. */
  enabled?: boolean;
  description?: string;
  /** What its rule is called, when not the same as the policy. */
  ruleName?: string;
};

/** The exits' ports, which deriveExitPort in packages/vpn makes from their names. */
const exitPorts = ["28836", "22171", "23855"];

/**
 * One rule each, because the provider takes one. Administration is a policy
 * per protocol since NetBird can turn the protocol "all" bidirectional.
 */
export const policies: Record<string, Policy> = {
  /** NetBird's own, which connects everything to everything. */
  Default: {
    from: "All",
    to: "All",
    protocol: "all",
    bidirectional: true,
    enabled: false,
    description:
      "This is a default rule that allows connections between all the resources",
  },
  "Jaritanet devices": {
    from: "Jaritanet devices",
    to: "Jaritanet devices",
    protocol: "all",
    bidirectional: true,
  },
  "Jaritanet servers": {
    from: "Jaritanet servers",
    to: "Jaritanet servers",
    protocol: "icmp",
    bidirectional: true,
  },
  "Jaritanet administration": {
    ruleName: "Mac tcp",
    from: "Jaritanet operators",
    to: "Jaritanet servers",
    protocol: "tcp",
    bidirectional: false,
  },
  "Jaritanet administration udp": {
    from: "Jaritanet operators",
    to: "Jaritanet servers",
    protocol: "udp",
    bidirectional: false,
  },
  "Jaritanet administration icmp": {
    from: "Jaritanet operators",
    to: "Jaritanet servers",
    protocol: "icmp",
    bidirectional: false,
  },
  "Jaritanet kubelet": {
    from: "Jaritanet control plane",
    to: "Jaritanet agents",
    protocol: "tcp",
    ports: ["10250"],
    bidirectional: false,
  },
  "Jaritanet agent API": {
    from: "Jaritanet agents",
    to: "Jaritanet control plane",
    protocol: "tcp",
    ports: ["6443", "10250"],
    bidirectional: false,
  },
  "Jaritanet Cilium health": {
    from: "Jaritanet servers",
    to: "Jaritanet servers",
    protocol: "tcp",
    ports: ["4240"],
    bidirectional: true,
  },
  "Jaritanet exit listeners": {
    ruleName: "Jaritanet exit listeners tcp",
    from: "Jaritanet VPN entries",
    to: "Jaritanet servers",
    protocol: "tcp",
    ports: exitPorts,
    bidirectional: false,
  },
  "Jaritanet exit listeners UDP": {
    from: "Jaritanet VPN entries",
    to: "Jaritanet servers",
    protocol: "udp",
    ports: exitPorts,
    bidirectional: false,
  },
  "Jaritanet SMB": {
    from: "Jaritanet TV",
    to: "Jaritanet files",
    protocol: "tcp",
    ports: ["445"],
    bidirectional: false,
  },
};

/**
 * Networks a server carries for the other servers, besides its pods (nodes.ts).
 * Never give personal devices one: a routed network bypasses the policies
 * between peers. Nor masquerade it, which would replace the source address
 * Cilium identifies traffic by.
 */
export const routes = [
  {
    /** The Kubernetes API's address, on sympathy's jnet0. */
    networkId: "k3s-api",
    network: "10.99.0.1/32",
    peer: "sympathy",
    description: "Jaritanet sympathy",
  },
];
