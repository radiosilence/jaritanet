import { describe, expect, it } from "vitest";
import { buildProfile, flag } from "./singbox.ts";

const node = {
  name: "primary",
  server: "1.2.3.4",
  hysteria: {
    altPorts: [3478],
    certificate: "pem",
    obfsPassword: "obfs",
    passwords: { jc: "jc-hy2" },
    port: 443,
    sni: "sni.example",
  },
  reality: {
    publicKey: "pk",
    serverNames: ["koan.rocks", "www.bing.com"],
    shortId: "sid",
    uuids: { guest1: "uuid-guest1", jc: "uuid-jc" },
  },
};
const exits = [
  {
    name: "home",
    port: 9000,
    method: "aes-128-gcm",
    password: "ss-psk",
    server: "100.74.66.121",
  },
];

const tags = (p: ReturnType<typeof buildProfile>) =>
  (p.outbounds as { tag: string }[]).map((o) => o.tag);
const outs = (p: ReturnType<typeof buildProfile>) =>
  p.outbounds as {
    tag: string;
    outbounds?: string[];
    server?: string;
    uuid?: string;
    domain_resolver?: string;
    hop_interval?: string;
    hop_interval_max?: string;
    server_port?: number;
    server_ports?: string[];
    tls?: { server_name?: string };
    transport?: Record<string, string>;
  }[];

describe("buildProfile IPv6", () => {
  const rules = (role: "admin" | "guest") =>
    buildProfile({ name: "jc", role }, [node], "ts.net", exits).route.rules as {
      ip_cidr?: string[];
      ip_version?: number;
      action?: string;
    }[];

  // A reset after the tun's handshake never triggers happy-eyeballs, so IPv6
  // is refused before sniff (after which reject only closes), and tailnet IPv6
  // is routed before that.
  it.each(["admin", "guest"] as const)(
    "refuses IPv6 for %s before sniff",
    (role) => {
      const r = rules(role);
      const tailnet = r.findIndex((x) =>
        x.ip_cidr?.includes("fd7a:115c:a1e0::/48"),
      );
      const dns = r.findIndex(
        (x) => x.ip_version === 6 && x.action === "hijack-dns",
      );
      const reject = r.findIndex(
        (x) => x.ip_version === 6 && x.action === "reject",
      );
      const sniff = r.findIndex((x) => x.action === "sniff");
      expect(tailnet).toBe(0);
      expect(dns).toBe(1);
      expect(reject).toBe(2);
      expect(sniff).toBeGreaterThan(reject);
    },
  );
});

describe("buildProfile roles", () => {
  it("gives an admin hy2 + reality with their own UUID, plus the exit axis", () => {
    const p = buildProfile(
      { name: "jc", role: "admin" },
      [node],
      "ts.net",
      exits,
    );
    const t = tags(p);
    expect(t).toContain("hy2-primary-443");
    expect(t).toContain("reality-primary-koan");
    expect(t).toContain("exit-select");
    expect(t).toContain("exit-home");
    expect(p.route.final).toBe("exit-select");

    const realityOut = (p.outbounds as { tag: string; uuid?: string }[]).find(
      (o) => o.tag === "reality-primary-koan",
    );
    expect(realityOut?.uuid).toBe("uuid-jc");

    // The ss PSK reaches an admin profile.
    const exitOut = (p.outbounds as { tag: string; password?: string }[]).find(
      (o) => o.tag === "exit-home",
    );
    expect(exitOut?.password).toBe("ss-psk");
  });

  it("gives a guest reality-only, direct egress, and no exit/hy2/PSK", () => {
    const p = buildProfile(
      { name: "guest1", role: "guest" },
      [node],
      "ts.net",
      exits,
    );
    const t = tags(p);
    expect(t).toContain("reality-primary-koan");
    expect(t).not.toContain("hy2-primary-443");
    expect(t).not.toContain("exit-select");
    expect(t).not.toContain("exit-home");
    expect(p.route.final).toBe("entry-select");
    // Xray blackholes loopback for guests, so the gateway cache can't answer.
    expect(p.dns.final).toBe("cf-doh");
    expect(p.route.default_domain_resolver).toBe("cf-doh");

    const realityOut = (p.outbounds as { tag: string; uuid?: string }[]).find(
      (o) => o.tag === "reality-primary-koan",
    );
    expect(realityOut?.uuid).toBe("uuid-guest1");

    // No outbound anywhere carries the ss PSK for a guest.
    const json = JSON.stringify(p);
    expect(json).not.toContain("ss-psk");
  });
});

describe("buildProfile exit axis", () => {
  const admin = { name: "jc", role: "admin" } as const;
  const edge = { ...node, name: "edge1", server: "5.6.7.8" };
  const exitOut = (nodes: (typeof node)[]) =>
    (
      buildProfile(admin, nodes, "ts.net", exits).outbounds as {
        tag: string;
        server?: string;
        detour?: string;
      }[]
    ).find((o) => o.tag === "exit-home");

  it("dials the exit node's own address, not a loopback on the entry", () => {
    expect(exitOut([node])?.server).toBe("100.74.66.121");
  });

  // The two axes are independent: the exit is reached over the tailnet, which
  // every entry is a member of, so an exit must not pin to nodes[0].
  it("detours through entry-select whatever the entry count", () => {
    expect(exitOut([node])?.detour).toBe("entry-select");
    expect(exitOut([node, edge])?.detour).toBe("entry-select");
  });
});

describe("buildProfile hy2 ports", () => {
  const admin = { name: "jc", role: "admin" } as const;

  it("gives every listening port its own outbound, main port untagged", () => {
    const p = buildProfile(admin, [node], "ts.net");
    const t = tags(p);
    expect(t).toContain("hy2-primary-443");
    expect(t).toContain("hy2-primary-3478");

    const outs = p.outbounds as { tag: string; server_port?: number }[];
    expect(outs.find((o) => o.tag === "hy2-primary-443")?.server_port).toBe(
      443,
    );
    expect(outs.find((o) => o.tag === "hy2-primary-3478")?.server_port).toBe(
      3478,
    );
  });

  it("pins the server's own certificate on every port and never skips verification", () => {
    const p = buildProfile(admin, [node], "ts.net");
    const hy2s = (
      p.outbounds as {
        type: string;
        tls?: { certificate?: string; insecure?: boolean };
      }[]
    ).filter((o) => o.type === "hysteria2");
    expect(hy2s).toHaveLength(2);
    for (const o of hy2s) {
      expect(o.tls?.certificate).toBe("pem");
      expect(o.tls?.insecure).toBeUndefined();
    }
  });

  it("puts alt ports in the urltest, so a blocked port fails over unattended", () => {
    const p = buildProfile(admin, [node], "ts.net");
    const auto = (p.outbounds as { tag: string; outbounds?: string[] }[]).find(
      (o) => o.tag === "auto",
    );
    expect(auto?.outbounds).toEqual([
      "hy2-primary-443",
      "hy2-primary-3478",
      "reality-primary-koan",
      "reality-primary-bing",
    ]);
  });

  it("emits only the main port when a node has no alt ports", () => {
    const bare = { ...node, hysteria: { ...node.hysteria, altPorts: [] } };
    const t = tags(buildProfile(admin, [bare], "ts.net"));
    expect(t).toContain("hy2-primary-443");
    expect(t).not.toContain("hy2-primary-3478");
  });

  it("keeps hy2 off a guest profile whatever ports the node serves", () => {
    const json = JSON.stringify(
      buildProfile({ name: "guest1", role: "guest" }, [node], "ts.net"),
    );
    expect(json).not.toContain("3478");
  });
});

describe("buildProfile REALITY identities", () => {
  const admin = { name: "jc", role: "admin" } as const;
  const guest = { name: "guest1", role: "guest" } as const;
  const oneSni = {
    ...node,
    reality: { ...node.reality, serverNames: ["koan.rocks"] },
  };

  it("gives each SNI its own outbound on the same credentials", () => {
    const outs = buildProfile(admin, [node], "ts.net").outbounds as {
      tag: string;
      uuid?: string;
      tls?: { server_name?: string };
    }[];
    const first = outs.find((o) => o.tag === "reality-primary-koan");
    const second = outs.find((o) => o.tag === "reality-primary-bing");

    expect(first?.tls?.server_name).toBe("koan.rocks");
    expect(second?.tls?.server_name).toBe("www.bing.com");
    // Same inbound, so the credentials must not diverge with the identity.
    expect(second?.uuid).toBe("uuid-jc");
    expect(first?.uuid).toBe(second?.uuid);
  });

  it("gives a guest a urltest, so an intercepted SNI fails over unattended", () => {
    const p = buildProfile(guest, [node], "ts.net");
    const auto = (p.outbounds as { tag: string; outbounds?: string[] }[]).find(
      (o) => o.tag === "auto",
    );
    // Reality-only, but no longer a single point of failure.
    expect(auto?.outbounds).toEqual([
      "reality-primary-koan",
      "reality-primary-bing",
    ]);
    expect(tags(p)).not.toContain("hy2-primary-443");
  });

  it("tries the first name alone when the node says so, on every port", () => {
    const own = {
      ...node,
      reality: {
        ...node.reality,
        altPorts: [2083],
        autoNames: "first" as const,
      },
    };
    const p = buildProfile(admin, [own, oneSni], "ts.net");
    const group = (tag: string) =>
      outs(p).find((o) => o.tag === tag)?.outbounds ?? [];
    for (const auto of ["auto-primary", "auto-all"]) {
      expect(group(auto)).toContain("reality-primary-koan");
      expect(group(auto)).toContain("reality-primary-koan-2083");
      expect(group(auto)).not.toContain("reality-primary-bing");
    }
    // Still there to pick by hand.
    expect(group("primary")).toContain("reality-primary-bing");
  });

  it("keeps the other names pickable when that leaves one to try", () => {
    const own = {
      ...node,
      reality: { ...node.reality, autoNames: "first" as const },
    };
    const p = buildProfile(guest, [own], "ts.net");
    expect(tags(p)).not.toContain("auto");
    expect(outs(p).find((o) => o.tag === "entry-select")?.outbounds).toEqual([
      "reality-primary-koan",
      "reality-primary-bing",
    ]);
  });

  it("skips the urltest when a guest node serves one identity", () => {
    const p = buildProfile(guest, [oneSni], "ts.net");
    expect(tags(p)).not.toContain("auto");
    const entry = (p.outbounds as { tag: string; default?: string }[]).find(
      (o) => o.tag === "entry-select",
    );
    expect(entry?.default).toBe("reality-primary-koan");
  });
});

describe("buildProfile XHTTP variant", () => {
  const admin = { name: "jc", role: "admin" } as const;
  const guest = { name: "guest1", role: "guest" } as const;
  const cdnNode = {
    ...node,
    xhttp: { host: "cdn.example.com", path: "/secret" },
  };

  // A sing-box core rejects the transport, and every device fetches this
  // variant, so a node serving XHTTP must not change it at all.
  it("leaves the sing-box profile exactly as it is", () => {
    for (const user of [admin, guest]) {
      expect(buildProfile(user, [cdnNode], "ts.net")).toEqual(
        buildProfile(user, [node], "ts.net"),
      );
    }
  });

  it("dials the CDN hostname over XHTTP with the user's REALITY UUID", () => {
    const p = buildProfile(admin, [cdnNode], "ts.net", [], "sbr");
    const out = outs(p).find((o) => o.tag === "xhttp-primary");
    expect(out?.server).toBe("cdn.example.com");
    expect(out?.tls?.server_name).toBe("cdn.example.com");
    expect(out?.transport).toEqual({
      type: "xhttp",
      path: "/secret",
      mode: "packet-up",
      host: "cdn.example.com",
    });
    expect(out?.uuid).toBe("uuid-jc");
  });

  // Every other resolver detours through the tunnel, which this leaf may be
  // the only way into.
  it("resolves the CDN hostname outside the tunnel", () => {
    const p = buildProfile(guest, [cdnNode], "ts.net", [], "sbr");
    const out = outs(p).find((o) => o.tag === "xhttp-primary");
    expect(out?.domain_resolver).toBe("local");
    expect(p.dns.servers).toContainEqual({ type: "local", tag: "local" });
  });

  it("puts XHTTP last in the urltest, for admins and guests alike", () => {
    const auto = (user: typeof admin | typeof guest) =>
      outs(buildProfile(user, [cdnNode], "ts.net", [], "sbr")).find(
        (o) => o.tag === "auto",
      )?.outbounds;
    expect(auto(admin)?.at(-1)).toBe("xhttp-primary");
    expect(auto(guest)).toEqual([
      "reality-primary-koan",
      "reality-primary-bing",
      "xhttp-primary",
    ]);
  });

  // sbr binds its own sockets to the physical interface whatever the profile
  // says, and warns about a key it ignores. It caps UDP apart from the tun MTU,
  // so its tun can take a large one for TCP.
  it("differs only by auto_detect_interface and the tun MTU for a node without XHTTP", () => {
    const singBox = buildProfile(admin, [node], "ts.net");
    expect(singBox.route.auto_detect_interface).toBe(true);
    expect(singBox.inbounds[0]).toMatchObject({ mtu: 1280 });
    expect(singBox.inbounds[0]).not.toHaveProperty("udp_mtu");
    const { auto_detect_interface: _, ...route } = singBox.route;
    expect(buildProfile(admin, [node], "ts.net", [], "sbr")).toEqual({
      ...singBox,
      inbounds: [{ ...singBox.inbounds[0], mtu: 9000, udp_mtu: 1280 }],
      route,
    });
  });
});

describe("buildProfile XHTTP over REALITY", () => {
  const admin = { name: "jc", role: "admin" } as const;
  const guest = { name: "guest1", role: "guest" } as const;
  const muxNode = {
    ...node,
    reality: { ...node.reality, xhttpPort: 2053 },
    xhttp: { host: "cdn.example.com", path: "/secret" },
  };

  it("leaves the sing-box profile without it", () => {
    const p = buildProfile(admin, [muxNode], "ts.net");
    expect(tags(p)).not.toContain("xhttp-primary-2053");
  });

  it("dials the node with the first name's REALITY identity and no flow", () => {
    const p = buildProfile(guest, [muxNode], "ts.net", [], "sbr");
    const out = outs(p).find((o) => o.tag === "xhttp-primary-2053");
    const vision = outs(p).find((o) => o.tag === "reality-primary-koan");
    expect(out?.server_port).toBe(2053);
    expect(out?.server).toBe(vision?.server);
    expect(out?.tls).toEqual(vision?.tls);
    expect(out?.uuid).toBe("uuid-guest1");
    expect(out).not.toHaveProperty("flow");
    expect(out?.transport).toEqual({ type: "xhttp", path: "/" });
  });

  // sbr's urltest prefers earlier members within `tolerance`, so this order is
  // what keeps Vision the main path.
  it("comes after the Vision leaves and before the CDN leaf", () => {
    const p = buildProfile(guest, [muxNode], "ts.net", [], "sbr");
    expect(outs(p).find((o) => o.tag === "auto")?.outbounds).toEqual([
      "reality-primary-koan",
      "reality-primary-bing",
      "xhttp-primary-2053",
      "xhttp-primary",
    ]);
  });
});

describe("buildProfile hopping and extra ports", () => {
  const admin = { name: "jc", role: "admin" } as const;
  const guest = { name: "guest1", role: "guest" } as const;
  const wide = {
    ...node,
    hysteria: { ...node.hysteria, hop: { from: 50000, to: 59999 } },
    reality: { ...node.reality, altPorts: [2083] },
  };
  const leaf = (p: ReturnType<typeof buildProfile>, tag: string) =>
    outs(p).find((o) => o.tag === tag);

  it("hops one QUIC connection across the range, beside the fixed ports", () => {
    const p = buildProfile(admin, [wide], "ts.net");
    const hop = leaf(p, "hy2-primary-hop");
    expect(hop?.server_ports).toEqual(["50000:59999"]);
    // Both ends of the range, or the client hops on a fixed period.
    expect(hop?.hop_interval).toBe("15s");
    expect(hop?.hop_interval_max).toBe("45s");
    expect(hop).not.toHaveProperty("server_port");
    expect(tags(p)).toContain("hy2-primary-443");
    const auto = outs(p).find((o) => o.tag === "auto")?.outbounds;
    expect(auto).toContain("hy2-primary-hop");
  });

  it("offers the first name on each extra REALITY port", () => {
    const p = buildProfile(guest, [wide], "ts.net");
    const alt = leaf(p, "reality-primary-koan-2083");
    expect(alt?.server_port).toBe(2083);
    expect(alt?.tls?.server_name).toBe("koan.rocks");
    expect(tags(p)).not.toContain("reality-primary-bing-2083");
    expect(tags(p)).not.toContain("hy2-primary-hop");
  });
});

describe("buildProfile flags", () => {
  const admin = { name: "jc", role: "admin" } as const;

  it("renders a country code as its flag", () => {
    expect(flag("GB")).toBe("🇬🇧");
    expect(flag("ee")).toBe("🇪🇪");
  });

  it("probes all configured entries even without a matching exit", () => {
    const profile = buildProfile(
      admin,
      [node, { ...node, name: "kratt", server: "192.0.2.2" }],
      "ts.net",
    );
    expect(outs(profile).find((o) => o.tag === "auto-all")?.outbounds).toEqual(
      expect.arrayContaining(["hy2-primary-443", "hy2-kratt-443"]),
    );
  });

  it("flags each location group and exit, and no leaf", () => {
    const de = { ...node, name: "sympathy", country: "DE" };
    const ee = { ...node, name: "kratt", country: "EE" };
    const gb = [{ ...exits[0], country: "GB" }];
    const p = buildProfile(admin, [de, ee], "ts.net", gb);
    const entry = outs(p).find((o) => o.tag === "entry-select");
    expect(entry?.outbounds).toEqual(["auto-all", "sympathy 🇩🇪", "kratt 🇪🇪"]);
    const exit = outs(p).find((o) => o.tag === "exit-select");
    expect(exit?.outbounds).toEqual(["exit-direct", "exit-home 🇬🇧"]);
    expect(tags(p)).toContain("hy2-kratt-443");
    expect(tags(p)).toContain("auto-kratt");
  });

  it("leaves a location without a country unflagged", () => {
    const p = buildProfile(admin, [node], "ts.net", exits);
    expect(tags(p)).toContain("exit-home");
  });
});
