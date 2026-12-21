import type * as pulumi from "@pulumi/pulumi";

/** NetBird's range, which administrators reach through an entry. */
export const MESH_CIDR = "10.91.0.0/16";

/**
 * Every destination that is not the public internet. One list for all the
 * transports: Xray denies it to guests, Hysteria and the exits to everyone,
 * apart from what `hysteriaAcl` lets through.
 */
export const PRIVATE_CIDRS = [
  "0.0.0.0/8", // Linux connects 0.0.0.0 to loopback
  "10.0.0.0/8",
  "100.64.0.0/10", // CGNAT
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved, and broadcast
  "::/128", // as 0.0.0.0
  "::1/128",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8", // multicast
];

/**
 * The machines the transports run on: their public addresses, and the ports a
 * client may use there. A connection from the machine itself does not pass its
 * provider's firewall, so without this a client would reach ports the internet
 * cannot. Administrators still reach every port at a NetBird address.
 */
export type Hosts = {
  addresses: pulumi.Input<string>[];
  tcp: number[];
  udp: number[];
};

/** The ranges between the open ports, such as `0-79`. */
function closed(open: number[]) {
  const edges = [-1, ...open.toSorted((a, b) => a - b), 65536];
  return edges
    .slice(1)
    .map((port, i) => [(edges[i] ?? 0) + 1, port - 1] as const)
    .filter(([from, to]) => from <= to)
    .map(([from, to]) => `${from}-${to}`);
}

/**
 * Hysteria's ACL. The first matching rule decides, and with an ACL Hysteria
 * resolves a name before matching it.
 *
 * A name can have an IPv4 and an IPv6 address, a rule matches on either, and
 * Hysteria then dials both. So each `direct` comes after every `reject` it is
 * not an exception to.
 *
 * For UDP, Hysteria resolves a name once to match it and again to send, so
 * there the ACL is only as good as the two answers agreeing.
 */
export function hysteriaAcl(addresses: string[], tcp: number[], udp: number[]) {
  const carved = ["10.0.0.0/8", "127.0.0.0/8"];
  const reject = (destination: string) => `reject(${destination})`;
  return [
    ...PRIVATE_CIDRS.filter((cidr) => !carved.includes(cidr)).map(reject),
    ...addresses.flatMap((address) => [
      ...closed(tcp).map((ports) => reject(`${address}, tcp/${ports}`)),
      ...closed(udp).map((ports) => reject(`${address}, udp/${ports}`)),
    ]),
    `direct(${MESH_CIDR})`,
    "direct(127.0.0.1, */53)",
    ...carved.map(reject),
    "direct(all)",
  ];
}

/**
 * ss-rust's ACL for an exit. It blocks a name when any address it resolves to
 * is listed, but looks the name up again to connect, and allows it when the
 * first lookup fails, so only a destination given as an address is certain.
 *
 * DNS and NetBird addresses go to the entry, so an exit needs no exception.
 */
export const EXIT_ACL = [
  "[outbound_allow_all]",
  "[outbound_block_list]",
  ...PRIVATE_CIDRS,
  "",
].join("\n");

/**
 * What a guest may not reach through Xray: anything private, and the machines
 * themselves apart from the websites they serve.
 *
 * `finalRules` of an outbound only guests use, rather than routing rules:
 * routing decides once, on the first destination of a connection, while these
 * are checked against the address dialled and against every UDP packet.
 */
export const guestFinalRules = (addresses: string[]) => [
  { action: "block", ip: PRIVATE_CIDRS },
  {
    action: "block",
    ip: addresses,
    network: "tcp",
    port: closed([80, 443]).join(),
  },
  { action: "block", ip: addresses, network: "udp" },
];
