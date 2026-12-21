import { BlockList, isIPv6 } from "node:net";
import { describe, expect, it } from "vitest";
import {
  EXIT_ACL,
  guestRules,
  hysteriaAcl,
  PRIVATE_CIDRS,
} from "./destinations.ts";

const family = (ip: string) => (isIPv6(ip) ? "ipv6" : "ipv4");

describe("PRIVATE_CIDRS", () => {
  const list = new BlockList();
  for (const cidr of PRIVATE_CIDRS) {
    const [ip = "", prefix] = cidr.split("/");
    list.addSubnet(ip, Number(prefix), family(ip));
  }

  it.each([
    "0.0.0.0",
    "10.42.0.1",
    "10.91.5.1",
    "100.100.100.100",
    "127.0.0.1",
    "169.254.169.254",
    "172.31.255.255",
    "192.168.50.1",
    "239.255.255.250",
    "255.255.255.255",
    "::",
    "::1",
    "fd7a:115c:a1e0::1",
    "fe80::1",
    "ff02::1",
  ])("covers %s", (ip) => expect(list.check(ip, family(ip))).toBe(true));

  it.each(["1.1.1.1", "100.128.0.1", "172.32.0.1", "2606:4700::1111"])(
    "leaves %s alone",
    (ip) => expect(list.check(ip, family(ip))).toBe(false),
  );
});

describe("guestRules", () => {
  it("denies private ranges, and the hosts except their websites", () => {
    expect(guestRules(["guest1"], ["192.0.2.1"])).toEqual([
      { user: ["guest1"], ip: PRIVATE_CIDRS, outboundTag: "block" },
      {
        user: ["guest1"],
        ip: ["192.0.2.1"],
        network: "tcp",
        port: "0-79,81-442,444-65535",
        outboundTag: "block",
      },
      {
        user: ["guest1"],
        ip: ["192.0.2.1"],
        network: "udp",
        outboundTag: "block",
      },
    ]);
  });

  // A rule with no users would apply to everyone.
  it("is empty without guests", () =>
    expect(guestRules([], ["192.0.2.1"])).toEqual([]));
});

describe("hysteriaAcl", () => {
  const acl = hysteriaAcl(["192.0.2.1"], ["tcp/443"]);

  it("rejects every private range", () => {
    for (const cidr of PRIVATE_CIDRS) expect(acl).toContain(`reject(${cidr})`);
  });

  it("puts each exception before the reject it carves, and after the rest", () => {
    expect(acl.slice(PRIVATE_CIDRS.length - 2)).toEqual([
      "direct(10.91.0.0/16)",
      "direct(127.0.0.1, */53)",
      "reject(10.0.0.0/8)",
      "reject(127.0.0.0/8)",
      "direct(192.0.2.1, tcp/443)",
      "reject(192.0.2.1)",
      "direct(all)",
    ]);
  });
});

it("EXIT_ACL blocks every private range and nothing else", () => {
  expect(EXIT_ACL.split("\n").filter((l) => l && !l.startsWith("["))).toEqual(
    PRIVATE_CIDRS,
  );
});
