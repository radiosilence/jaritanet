import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as command from "@pulumi/command";
import * as pulumi from "@pulumi/pulumi";
import { sniLabel, XHTTP_REALITY_PATH } from "./reality.ts";
import type { VpnUser } from "./users.ts";

/**
 * One node in the client profile — the gateway, an entry node or an edge.
 * Credentials are per-user: `reality.uuids[name]` for every user,
 * `hysteria.passwords[name]` for admins only (guests have no hy2 credential).
 * The obfs password is server-wide. `country` (ISO 3166-1 alpha-2) puts a
 * flag on the node's group in the picker.
 */
export type SingboxNode = {
  country?: string;
  name: string;
  server: pulumi.Input<string>;
  hysteria: {
    altPorts: number[];
    /** The server's self-signed cert, PEM: the only one its outbounds accept. */
    certificate: pulumi.Input<string>;
    /** The port range redirected to `port`, for a port-hopping leaf. */
    hop?: { from: number; to: number };
    obfsPassword: pulumi.Input<string>;
    passwords: Record<string, pulumi.Input<string>>;
    port: number;
    sni: string;
  };
  reality: {
    /** More ports the inbound listens on, offered for the first name. */
    altPorts?: number[];
    /** Which names the automatic choice tries; see XrayConfSchema. */
    autoNames?: "all" | "first";
    /** The port of the XHTTP-over-REALITY inbound (sbr profiles only). */
    xhttpPort?: number;
    publicKey: pulumi.Input<string>;
    serverNames: string[];
    shortId: pulumi.Input<string>;
    uuids: Record<string, pulumi.Input<string>>;
  };
  /** The CDN-fronted XHTTP entry, when the node serves one (sbr profiles only). */
  xhttp?: { host: string; path: pulumi.Input<string> };
};

/** The same shape with Outputs resolved to plain strings (for JSON.stringify). */
export type ResolvedNode = {
  country?: string;
  name: string;
  server: string;
  hysteria: {
    altPorts: number[];
    certificate: string;
    hop?: { from: number; to: number };
    obfsPassword: string;
    passwords: Record<string, string>;
    port: number;
    sni: string;
  };
  reality: {
    altPorts?: number[];
    autoNames?: "all" | "first";
    xhttpPort?: number;
    publicKey: string;
    serverNames: string[];
    shortId: string;
    uuids: Record<string, string>;
  };
  xhttp?: { host: string; path: string };
};

/** A selectable egress exit — a Shadowsocks proxy reached via the entry gateway. */
export type Exit = {
  country?: string;
  name: string;
  port: number;
  method: string;
  password: pulumi.Input<string>;
  server: pulumi.Input<string>;
};

export type ResolvedExit = {
  country?: string;
  name: string;
  port: number;
  method: string;
  password: string;
  server: string;
};

/**
 * The flag emoji for an ISO 3166-1 alpha-2 code: each letter maps to its
 * regional indicator symbol, and a pair of those renders as the flag.
 */
export const flag = (country: string) =>
  String.fromCodePoint(
    ...[...country.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65),
  );

// A location's picker tag, with its flag when the location has a country. Only
// the groups a human picks between carry one; leaves keep plain tags.
const flagged = (tag: string, country?: string) =>
  country ? `${tag} ${flag(country)}` : tag;
const nodeTag = (n: ResolvedNode) => flagged(n.name, n.country);
const exitTag = (e: ResolvedExit) => flagged(`exit-${e.name}`, e.country);

// The tun MTU sets two unrelated things.
//
// TCP: both clients end apps' TCP on the device, so the MTU is only the segment
// size between an app's kernel and the client, and larger is cheaper (sbr's
// tun_bench: 9000 against 1280 is ~1.9x the throughput at 38-45% less CPU per
// byte). The proxy's own connections take their sizes from the physical
// interface, so neither Reality's TCP nor hy2's QUIC sees the tun MTU.
//
// UDP: datagrams are relayed one for one, so the MTU is also the largest an
// app sends, and apps' own QUIC finds its path MTU through the proxy, whose
// far side accepts 1500. Over hy2 on a reduced-MTU hostile/mobile net (~1400:
// IPv4 20 + UDP 8 + QUIC/AEAD/Salamander ~70 of overhead, so inner <= ~1330)
// anything larger is split in two, and losing either half loses the datagram.
// 1280, the IPv6 floor, keeps every datagram whole.
//
// sing-box has one knob for both, so its profiles stay at 1280 and pay for it
// in TCP. sbr separates them: 9000, its own default, for TCP, and
// `udp_mtu` holding UDP to 1280. It drops DF and IPv6 datagrams over the cap,
// which path MTU discovery reads as too big, and relays the rest whole, so the
// nested AWS Client VPN keeps working (radiosilence/sbr#157).
const TUN_MTU = 1280;
const SBR_TUN_MTU = { mtu: 9000, udp_mtu: TUN_MTU };

// The same server on each of its listening ports — which port survives is a
// property of the client's network, not of the node (see HysteriaConfSchema),
// so every port is an outbound and the urltest finds the one that works. Every
// tag names its own port: in a picker holding several ports and several REALITY
// identities, a bare `hy2-<node>` says nothing about what it actually dials.
const hy2Tag = (n: ResolvedNode, port: number) => `hy2-${n.name}-${port}`;
const hy2 = (n: ResolvedNode, password: string, port: number) => ({
  type: "hysteria2",
  tag: hy2Tag(n, port),
  server: n.server,
  server_port: port,
  password,
  obfs: { type: "salamander", password: n.hysteria.obfsPassword },
  tls: {
    enabled: true,
    server_name: n.hysteria.sni,
    certificate: n.hysteria.certificate,
  },
});
const hy2Ports = (n: ResolvedNode) => [n.hysteria.port, ...n.hysteria.altPorts];
// Port hopping: one QUIC connection that moves to a new port in the range
// every 15 to 45 s, so a block keyed on one destination port loses the flow
// rather than killing it. The interval is drawn afresh for each hop, since a
// connection that changes port on the dot is a pattern of its own. Beside the
// fixed ports, not instead of them: 3478 and 4500 are there for networks that
// open only those.
const hy2HopTag = (n: ResolvedNode) => `hy2-${n.name}-hop`;
const hy2Hop = (
  n: ResolvedNode,
  password: string,
  hop: NonNullable<ResolvedNode["hysteria"]["hop"]>,
) => {
  const { server_port: _, ...leaf } = hy2(n, password, n.hysteria.port);
  return {
    ...leaf,
    tag: hy2HopTag(n),
    server_ports: [`${hop.from}:${hop.to}`],
    hop_interval: "15s",
    hop_interval_max: "45s",
  };
};
const hy2Tags = (n: ResolvedNode) => [
  ...hy2Ports(n).map((p) => hy2Tag(n, p)),
  ...(n.hysteria.hop ? [hy2HopTag(n)] : []),
];
// One outbound per identity, all the same inbound: same UUID, key and shortId,
// differing only in the name the ClientHello claims. Which identity survives is
// a property of the network (see XrayConfSchema), so each is in the picker, and
// `autoNames` decides whether the urltest tries them all or the first alone.
// Tagged by identity for the same reason hy2 is tagged by port.
const realityTag = (n: ResolvedNode, sni: string, port = 443) =>
  port === 443
    ? `reality-${n.name}-${sniLabel(sni)}`
    : `reality-${n.name}-${sniLabel(sni)}-${port}`;
// Every name on 443, and the first name on each further port: a block aimed
// at TCP/443 leaves those, and the picker grows by a port, not by every name
// times every port.
const realityLeaves = (n: ResolvedNode) => [
  ...n.reality.serverNames.map((sni) => ({ sni, port: 443 })),
  ...(n.reality.altPorts ?? []).map((port) => ({
    sni: n.reality.serverNames[0],
    port,
  })),
];
const realityTags = (n: ResolvedNode) =>
  realityLeaves(n).map(({ sni, port }) => realityTag(n, sni, port));
const realityAutoTags = (n: ResolvedNode) =>
  realityLeaves(n)
    .filter(
      ({ sni }) =>
        n.reality.autoNames !== "first" || sni === n.reality.serverNames[0],
    )
    .map(({ sni, port }) => realityTag(n, sni, port));
const reality = (n: ResolvedNode, uuid: string, sni: string, port = 443) => ({
  type: "vless",
  tag: realityTag(n, sni, port),
  server: n.server,
  server_port: port,
  uuid,
  flow: "xtls-rprx-vision",
  tls: {
    enabled: true,
    server_name: sni,
    utls: { enabled: true, fingerprint: "chrome" },
    reality: {
      enabled: true,
      public_key: n.reality.publicKey,
      short_id: n.reality.shortId,
    },
  },
});
// VLESS over XHTTP through a CDN. `xhttp` is an sbr extension, not a sing-box
// transport, so only the sbr variant of a profile carries this. The server is
// the CDN hostname, which resolves to the CDN's edge rather than the node, and
// it resolves through `local`, the network's own resolver: every other resolver
// detours through the tunnel, and this outbound may be the only way into it.
// Not DoH to a public resolver: a network hostile enough to leave only this
// path open is one that blocks those, and then the last resort could not
// resolve at all. No `flow`, since Vision needs the raw TLS stream.
const xhttpTag = (n: ResolvedNode) => `xhttp-${n.name}`;
const xhttp = (
  cdn: NonNullable<ResolvedNode["xhttp"]>,
  n: ResolvedNode,
  uuid: string,
) => ({
  type: "vless",
  tag: xhttpTag(n),
  server: cdn.host,
  server_port: 443,
  uuid,
  domain_resolver: "local",
  tls: { enabled: true, server_name: cdn.host },
  transport: {
    type: "xhttp",
    path: cdn.path,
    mode: "packet-up",
    host: cdn.host,
  },
});
// VLESS over XHTTP with REALITY, straight to the node: the first name, on its
// own port. Unlike the Vision leaves it multiplexes, so it is the leaf that
// survives a rule counting parallel handshakes to one address. sbr only, for
// the reason the CDN leaf is. Mode `auto`, which over REALITY is stream-one.
const xhttpRealityTag = (n: ResolvedNode, port: number) =>
  `xhttp-${n.name}-${port}`;
const xhttpReality = (n: ResolvedNode, uuid: string, port: number) => {
  const { flow: _, ...leaf } = reality(n, uuid, n.reality.serverNames[0], port);
  return {
    ...leaf,
    tag: xhttpRealityTag(n, port),
    transport: { type: "xhttp", path: XHTTP_REALITY_PATH },
  };
};
/**
 * What the urltests fetch through each member. sing-box asks for its headers,
 * to time the path. sbr then reads the first 64 KiB as well, because a censor
 * that freezes a flow lets the handshake and a few kilobytes through first: a
 * 204 succeeds on a frozen path, and this does not.
 *
 * It is hosted on none of the entries. Both clients move only to a member whose
 * probe succeeded, so with the file on one entry, that entry going down would
 * fail the probe through every other and leave the client on the dead one. It
 * would also add the distance between the two entries to the others' delays.
 * Google's edge is close to all of them, and a versioned library there does not
 * change or go away.
 */
export const PROBE_URL =
  "https://www.gstatic.com/firebasejs/12.0.0/firebase-auth.js";
const urltest = (tag: string, outbounds: string[]) => ({
  type: "urltest",
  tag,
  outbounds,
  url: PROBE_URL,
  // 1m across nine candidates was ~540 handshakes an hour, and on cellular
  // each wakeup holds the radio in a high-power RRC state for seconds
  // afterwards, so the modem never reached deep idle. It bought nothing:
  // which entry survives is a property of the *network*, and sing-box
  // re-checks when the default interface changes — i.e. exactly when the
  // answer can have changed. Between those events, re-probing a working path
  // every minute only costs battery.
  interval: "10m",
  // Stop probing a group nobody is routing through. Without it, every
  // per-node group keeps testing forever once a multi-node profile exists.
  idle_timeout: "30m",
  tolerance: 100,
});
const selector = (tag: string, outbounds: string[], def: string) => ({
  type: "selector",
  tag,
  outbounds,
  default: def,
});

/**
 * Builds the sing-box client profile object from resolved node data.
 *
 * We build an object and `JSON.stringify` it rather than templating a JSON
 * string — that can't emit invalid JSON, and the group layout is just data.
 *
 * Two independent axes:
 *   - `entry-select` — which gateway/transport you enter through. Every leaf is
 *     one (node, hy2 port) or (node, REALITY identity) pair, since those are
 *     what a hostile network blocks individually; `auto` urltests the lot and
 *     takes the fastest that answers. Expands with node count: one node →
 *     [auto, leaves]; N → auto-all | per-host groups.
 *   - `exit-select` — where you egress: `entry-select` (direct, at the gateway)
 *     or an `exit-<name>` (a Shadowsocks proxy on that exit, dialled via the
 *     entry gateway). Route `final` points here; tailnet + DNS stay on
 *     `entry-select` so they egress at the gateway, never via an exit.
 *
 * Each exit outbound targets the exit node's own (tailnet) address and detours
 * through `entry-select`, so the inner address resolves at whichever entry the
 * client is using. Every entry is a tailnet member, so the two axes are
 * independent: any entry composes with any exit.
 *
 * Per-user + role-aware: reality outbounds use the user's own UUID; admins also
 * get hy2 (their per-node password) and the exit axis; guests are
 * reality-only with direct egress (no hy2, no exits) — and their exit/tailnet
 * access is additionally blackholed server-side, so the profile shape is a
 * convenience, not the security boundary.
 *
 * `client` picks the dialect. `sing-box` (the default, and what every device
 * is handed) is plain sing-box. `sbr` adds each node's XHTTP leaves: the one
 * over REALITY on its own port, then the CDN-fronted one, last in its urltest
 * as the slowest path, with the `local` resolver it needs. A sing-box core
 * rejects that profile outright, which is why it is a separate variant rather
 * than extra leaves in the one everyone fetches. Guests get the leaves too:
 * they are the same Xray, matching the same per-user guest rule.
 */
export function buildProfile(
  user: VpnUser,
  nodes: ResolvedNode[],
  magicdnsSuffix: string,
  exits: ResolvedExit[] = [],
  client: "sing-box" | "sbr" = "sing-box",
) {
  const isAdmin = user.role === "admin";
  // Guests resolve over DoH: Xray blackholes 127.0.0.0/8 for them before any
  // freedom allow rule applies, so the gateway cache never answers a guest.
  const resolver = isAdmin ? "gw-cache" : "cf-doh";
  // Guests get no exit axis — the ss PSK is never in their profile anyway.
  const effExits = isAdmin ? exits : [];
  const xhttpNodes = client === "sbr" ? nodes.filter((n) => n.xhttp) : [];
  const xhttpRealityPort = (n: ResolvedNode) =>
    client === "sbr" ? n.reality.xhttpPort : undefined;
  // Direct before the CDN: the CDN leaf is the slowest path and the last
  // resort. Order matters to sbr's urltest, which keeps an earlier member
  // unless a later one is more than `tolerance` faster.
  const xhttpTags = (n: ResolvedNode) => {
    const port = xhttpRealityPort(n);
    return [
      ...(port ? [xhttpRealityTag(n, port)] : []),
      ...(xhttpNodes.includes(n) ? [xhttpTag(n)] : []),
    ];
  };

  // Transports available to this user per node: reality always; hy2 admin-only.
  const autoTags = (n: ResolvedNode) =>
    isAdmin
      ? [...hy2Tags(n), ...realityAutoTags(n), ...xhttpTags(n)]
      : [...realityAutoTags(n), ...xhttpTags(n)];
  // Leaf outbounds in picker order — the manual drill-in under a node's group.
  const entryTags = (n: ResolvedNode) =>
    isAdmin
      ? [...hy2Tags(n), ...realityTags(n), ...xhttpTags(n)]
      : [...realityTags(n), ...xhttpTags(n)];
  const pickTags = (n: ResolvedNode) => [`auto-${n.name}`, ...entryTags(n)];

  const outbounds: Record<string, unknown>[] = [];
  for (const n of nodes) {
    for (const { sni, port } of realityLeaves(n)) {
      outbounds.push(reality(n, n.reality.uuids[user.name], sni, port));
    }
    const muxPort = xhttpRealityPort(n);
    if (muxPort) {
      outbounds.push(xhttpReality(n, n.reality.uuids[user.name], muxPort));
    }
    if (n.xhttp && xhttpNodes.includes(n)) {
      outbounds.push(xhttp(n.xhttp, n, n.reality.uuids[user.name]));
    }
    if (isAdmin) {
      // hy2's server auth is `userpass`, so the client's password must be
      // `<name>:<password>` — the server splits on the first colon to look the
      // user up. Sending the bare password fails auth for every admin.
      const pw = `${user.name}:${n.hysteria.passwords[user.name]}`;
      for (const port of hy2Ports(n)) outbounds.push(hy2(n, pw, port));
      if (n.hysteria.hop) outbounds.push(hy2Hop(n, pw, n.hysteria.hop));
    }
  }
  if (nodes.length === 1) {
    const n = nodes[0];
    const candidates = autoTags(n);
    if (candidates.length > 1) {
      outbounds.push(urltest("auto", candidates));
      outbounds.push(
        selector("entry-select", ["auto", ...entryTags(n)], "auto"),
      );
    } else {
      // One candidate, so nothing for a urltest to choose between: a guest on a
      // node with a single REALITY identity to try. Any others stay pickable.
      outbounds.push(selector("entry-select", entryTags(n), candidates[0]));
    }
  } else {
    for (const n of nodes) {
      outbounds.push(urltest(`auto-${n.name}`, autoTags(n)));
      outbounds.push(selector(nodeTag(n), pickTags(n), `auto-${n.name}`));
    }
    outbounds.push(urltest("auto-all", nodes.flatMap(autoTags)));
    outbounds.push(
      selector("entry-select", ["auto-all", ...nodes.map(nodeTag)], "auto-all"),
    );
  }

  // The exit axis only exists when there are exits — otherwise routing points
  // straight at entry-select (direct egress, no extra groups).
  if (effExits.length) {
    // Each exit: a Shadowsocks outbound dialled through whichever entry
    // `entry-select` picked. The exit's tailnet address resolves at that end,
    // and every gateway and edge is a tailnet member — so the axes are
    // genuinely independent and any entry can reach any exit.
    for (const e of effExits) {
      outbounds.push({
        type: "shadowsocks",
        tag: exitTag(e),
        server: e.server,
        server_port: e.port,
        method: e.method,
        password: e.password,
        detour: "entry-select",
      });
    }

    // exit-direct = egress at your entry gateway (no exit hop). A thin alias
    // for entry-select so the exit picker reads as egress locations
    // (`exit-direct`, `exit-home`, …) rather than showing "entry-select".
    // Not tagged `direct` — sing-box reserves that for its bypass outbound.
    outbounds.push(selector("exit-direct", ["entry-select"], "entry-select"));
    outbounds.push(
      selector(
        "exit-select",
        ["exit-direct", ...effExits.map(exitTag)],
        "exit-direct",
      ),
    );
  }

  const finalOutbound = effExits.length ? "exit-select" : "entry-select";

  return {
    log: { level: "info", timestamp: true },
    experimental: {
      // Persist the FULL positive DNS cache across restarts (store_dns, 1.14+),
      // so a cold app launch resolves recently-seen names from disk (~0ms) — not
      // just the rejected-response cache that 1.13's store_rdrc managed.
      // REQUIRES a 1.14+ core on EVERY client: store_dns hard-fails ("unknown
      // field") on 1.13.x. Don't merge this to main until the fleet is on 1.14.
      cache_file: { enabled: true, store_dns: true },
    },
    dns: {
      // Every resolver is pinned to entry-select (detour) so DNS egresses at the
      // gateway and NEVER inherits an exit hop, even when exit-select points at
      // an exit. default_domain_resolver (route) is set to match.
      servers: [
        // Primary: the gateway's own unbound cache, reached by dialing
        // 127.0.0.1:53 *at the gateway end* through the tunnel. Prefetch +
        // serve-expired keep the hot set warm, so even a client-cache miss is
        // answered from a Germany-local cache in one tunnel RTT — not a fresh
        // recursion from the client's location.
        {
          type: "udp",
          tag: "gw-cache",
          server: "127.0.0.1",
          detour: "entry-select",
        },
        // Manual-revert fallback: flip `final` to this if the gateway cache is
        // ever unreachable (sing-box does not auto-failover between servers).
        {
          type: "https",
          tag: "cf-doh",
          server: "1.1.1.1",
          detour: "entry-select",
        },
        {
          type: "udp",
          tag: "ts-dns",
          server: "100.100.100.100",
          detour: "entry-select",
        },
        // For the XHTTP leaf's CDN hostname only: nothing else names it, and it
        // must not need the tunnel to resolve.
        ...(xhttpNodes.length ? [{ type: "local", tag: "local" }] : []),
      ],
      rules: [{ domain_suffix: [magicdnsSuffix], server: "ts-dns" }],
      final: resolver,
      strategy: "ipv4_only",
      // Optimistic cache (1.14+): serve an expired entry instantly and refresh
      // it in the background, so an expired lookup never blocks on a tunnel RTT.
      // The client-side twin of unbound's serve-expired on the gateway — this is
      // what closes the last gap to "always ~0ms" DNS. 3d stale window.
      optimistic: { enabled: true, timeout: "3d" },
    },
    inbounds: [
      {
        type: "tun",
        tag: "tun-in",
        // Point-to-point tun endpoints. Deliberately NOT in 172.16/12 — that
        // whole range is a collision minefield: Docker bridges live at 172.17/18
        // and, worse, corporate AWS VPCs sit in 172.x. We were on 172.19.0.1/30,
        // which overlaps a work VPC (172.19.0.0/16) whose DNS resolver is at
        // VPC_base+2 = 172.19.0.2 — *exactly* our tun peer, so the tun silently
        // hijacked the VPC resolver whenever both VPNs were up. 198.18.0.0/15 is
        // IANA benchmarking space (RFC 2544): never a real destination, so it
        // can't collide with any VPC, Docker bridge, corp VPN, or home LAN.
        address: ["198.18.0.1/30", "fdfe:dcba:9876::1/126"],
        ...(client === "sbr" ? SBR_TUN_MTU : { mtu: TUN_MTU }),
        auto_route: true,
        strict_route: true,
        // `mixed` = kernel TCP stack (fast) + gVisor's userspace UDP stack. The
        // gVisor UDP path is LOAD-BEARING, not a perf knob: this client nests a
        // UDP-based corporate VPN (AWS Client VPN = OpenVPN/UDP) inside our
        // tunnel. The kernel `system` stack silently DROPS that nested UDP even
        // with perfect routing (endpoint→sing-box, VPC→AWS tun, all verified) —
        // gVisor reassembles it + does endpoint-independent NAT. Proven the hard
        // way: `system` broke the nested DB path with correct routing; switching
        // to gvisor/mixed fixed it instantly. DO NOT "optimise" back to `system`.
        // `mixed` keeps kernel TCP for everything else; pure `gvisor` also works
        // but costs more CPU.
        stack: "mixed",
      },
    ],
    outbounds,
    route: {
      default_domain_resolver: resolver,
      rules: [
        // Tailnet egresses at the gateway (into the mesh), never via an exit.
        { ip_cidr: ["fd7a:115c:a1e0::/48"], outbound: "entry-select" },
        // DNS to the tun's IPv6 address is still answered, since the OS may
        // use it as its resolver.
        { ip_version: 6, port: 53, action: "hijack-dns" },
        {
          // IPv6 is refused at the tun. DNS answers IPv4 only, but apps still
          // arrive with IPv6 literals (Netflix's API, browser DoH, cached AAAA),
          // and the OS prefers them whenever the local network has global IPv6.
          // An exit without IPv6 (a home connection) can only reset such a
          // connection after the tun has completed the handshake, so the app
          // never falls back. Refused here, the connect itself fails and
          // happy-eyeballs moves to IPv4. It must come before `sniff`: after
          // one, sing-box closes the connection instead of answering with a
          // RST. The tun keeps its IPv6 address so the OS still routes IPv6
          // into the tunnel rather than out of the physical interface.
          ip_version: 6,
          action: "reject",
        },
        { action: "sniff" },
        { protocol: "dns", action: "hijack-dns" },
        { ip_cidr: ["100.64.0.0/10"], outbound: "entry-select" },
      ],
      final: finalOutbound,
      // sing-box needs it to keep its own sockets off the tun; sbr always binds
      // them to the physical interface and warns that it ignores the key.
      ...(client === "sing-box" && { auto_detect_interface: true }),
    },
  };
}

/**
 * Tells Telegram where each user's profile now lives.
 *
 * Separate from how the profiles get served because that has changed — the
 * notification is the same either way, and it is the only thing that tells a
 * human their subscription URL moved.
 *
 * `trigger` is a hash of the profile content: an unchanged deploy must stay
 * silent, or the notification becomes noise nobody reads on the deploy that
 * matters.
 */
export function notifyProfileUrls(
  users: { name: string; role: string; url: pulumi.Input<string> }[],
  telegram: { botToken: pulumi.Output<string>; chatId: string },
  trigger: pulumi.Input<string>,
  dependsOn: pulumi.Resource[] = [],
) {
  const payload = pulumi
    .all(users.map((u) => pulumi.output(u.url)))
    .apply((urls) =>
      JSON.stringify(
        users.map((u, i) => ({ name: u.name, role: u.role, url: urls[i] })),
      ),
    );

  // The script is piped in rather than named on the command line. Naming it
  // puts an absolute path in the resource's inputs, and every input is a
  // trigger — so a deploy from a worktree rewrote the path, re-ran the command,
  // and Telegrammed every user a rotation that had not happened. Where the
  // program is checked out is not part of what is being deployed; the script
  // itself is.
  //
  // Still read relative to this file rather than the Pulumi working directory,
  // because the script ships with this package.
  const script = readFileSync(
    join(import.meta.dirname, "..", "scripts", "notify-singbox.ts"),
    "utf8",
  );

  return new command.local.Command(
    "singbox-notify",
    {
      create: "node --input-type=module-typescript",
      stdin: script,
      environment: {
        VPN_NOTIFY_USERS: payload,
        TELEGRAM_BOT_TOKEN: telegram.botToken,
        TELEGRAM_CHAT_ID: telegram.chatId,
      },
      triggers: [trigger],
    },
    { dependsOn },
  );
}
