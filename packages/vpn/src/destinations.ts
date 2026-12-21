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
 * The machines the transports run on: their public addresses, and the ports
 * they open to the internet, as `tcp/443`. A connection from the machine itself
 * does not pass its provider's firewall, so without this a client would reach
 * ports the internet cannot.
 */
export type Hosts = {
  addresses: pulumi.Input<string>[];
  ports: string[];
};

/**
 * Hysteria's ACL. The first matching rule decides, and with an ACL Hysteria
 * resolves a name before matching it.
 *
 * A name can have an IPv4 and an IPv6 address, a rule matches on either, and
 * Hysteria then dials both. So a `direct` comes after every `reject` it does
 * not carve an exception from.
 */
export function hysteriaAcl(addresses: string[], ports: string[]) {
  const carved = ["10.0.0.0/8", "127.0.0.0/8"];
  const reject = (address: string) => `reject(${address})`;
  return [
    ...PRIVATE_CIDRS.filter((cidr) => !carved.includes(cidr)).map(reject),
    `direct(${MESH_CIDR})`,
    "direct(127.0.0.1, */53)",
    ...carved.map(reject),
    ...addresses.flatMap((address) =>
      ports.map((port) => `direct(${address}, ${port})`),
    ),
    ...addresses.map(reject),
    "direct(all)",
  ];
}

/**
 * ss-rust's ACL for an exit. It blocks a name when any address it resolves to
 * is listed. DNS and NetBird addresses go to the entry, so an exit needs no
 * exception.
 */
export const EXIT_ACL = [
  "[outbound_allow_all]",
  "[outbound_block_list]",
  ...PRIVATE_CIDRS,
  "",
].join("\n");

/**
 * What a guest may not reach through Xray: anything private, and the machines
 * themselves apart from the websites they serve. Denials only: an `allow` for
 * the websites would also match a name that has a private address as well.
 */
export const guestRules = (guests: string[], addresses: string[]) =>
  guests.length
    ? [
        { user: guests, ip: PRIVATE_CIDRS, outboundTag: "block" },
        {
          user: guests,
          ip: addresses,
          network: "tcp",
          port: "0-79,81-442,444-65535",
          outboundTag: "block",
        },
        { user: guests, ip: addresses, network: "udp", outboundTag: "block" },
      ]
    : [];
