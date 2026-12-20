/**
 * What jaritanet is.
 *
 * This was `Pulumi.main.yaml` and a Zod parse over it. It is TypeScript now for
 * the reason the services became function calls: `packages/infra` is the
 * instance, not the class, so it can simply say what it runs. The compiler
 * checks the shape, the editor completes it, and a value needed twice is one
 * binding rather than two entries that can drift.
 *
 * The schemas survive as the layer that applies defaults and enforces the
 * invariants a type cannot — that `k3s.version` and `k3s.ciliumVersion` are a
 * tested pair, that no two REALITY server names share a first label. TypeScript
 * describes shapes; those are relationships.
 *
 * Only secrets stayed behind, in `secrets.ts`.
 */
import { ENTRY_SITE_DEST } from "@jaritanet/vpn";
import * as z from "zod";
import {
  AuthConfSchema,
  BlueskyConfSchema,
  CloudflareConfSchema,
  EdgeConfSchema,
  EntryNodeConfSchema,
  ExitConfSchema,
  FastmailConfSchema,
  GatewayConfSchema,
  TailnetAccountConfSchema,
  TelegramConfSchema,
  TraefikConfSchema,
  ZonesConfSchema,
} from "./schemas.ts";
import { CLOUD_NODE } from "./nodes.ts";
import { secrets } from "./secrets.ts";
import { VERSIONS } from "./versions.ts";

/** Namespace, and the annotation saying what put things in it. */
export const NAMESPACE = "jaritanet";
export const MANAGED_BY = "jaritanet";

/**
 * The node label key marking a machine as a VPN entry.
 *
 * One binding reaches both the command that labels the node and the
 * nodeSelector on every transport DaemonSet, so those cannot disagree. A
 * disagreement schedules zero pods onto a cluster reporting perfectly healthy —
 * the VPN goes dark with nothing anywhere reporting a fault.
 */
export const VPN_ENTRY_LABEL = "jaritanet.radiosilence.dev/vpn-entry";

/**
 * The node label key marking a machine as an exit; its value is the exit's
 * name, so one key serves every exit (see ExitConfSchema).
 */
const VPN_EXIT_LABEL = "jaritanet.radiosilence.dev/vpn-exit";

/**
 * The taint reserving a node for the VPN. An entry node exists to be an entry,
 * and an untainted 2 GB box with nothing requested on it is exactly where the
 * scheduler puts an unconstrained pod (nodes.ts tells how Hydra ended up on
 * the home box). The transports, exits and the cluster's own DaemonSets
 * tolerate it; nothing else does.
 */
export const VPN_RESERVED_TAINT = "jaritanet.radiosilence.dev/vpn-only";

/**
 * The TCP ports every entry's REALITY listens on besides 443. Cloudflare's
 * alternative HTTPS ports, so the traffic still looks like a site served on an
 * HTTPS port someone chose.
 */
const REALITY_ALT_PORTS = [2083, 2096];
// XHTTP over REALITY, on another of Cloudflare's alternative HTTPS ports.
const XHTTP_REALITY_PORT = 2053;

/**
 * Break-glass admin key, installed on the gateway and every edge over SSH
 * rather than at creation, so rotating it never replaces a box. Not a secret:
 * it is the public half.
 */
export const ADMIN_SSH_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIOKFd98fp579BSC4svd/E8h1Bs5aeu9Iv5qix40+WmI jc@blit.cc";

/**
 * Where each service is published.
 *
 * In the clear. These were encrypted on the grounds that a public repository
 * should not hand out the list, while conceding that every one of them carries
 * a certificate and is therefore in the Certificate Transparency logs already.
 * That distinction rested on the logs being awkward to search, and it has not
 * survived: crt.sh will list every name under a domain in one query. The
 * encryption was buying nothing and costing a rule that every doc and comment
 * in the repository had to avoid naming a host.
 *
 * Nothing here was ever a security control. `p.radiosilence.dev` is unguessable
 * by its *path*, which is a generated slug and stays secret; mariastew is a
 * write endpoint onto the media library and is gated by OIDC, not by its
 * address.
 *
 * A name with no entry is built and not published, which is a real state: the
 * samba shares are reached on the LAN and the tailnet and have no business
 * having an address.
 */
export const hostnames: Record<string, string> = {
  auth: "auth.blit.cc",
  blit: "blit.cc",
  dither: "dither.win",
  files: "files.radiosilence.dev",
  groglog: "groglog.io",
  ip: "ip.blit.cc",
  mariastew: "dl.blit.cc",
  koan: "koan.blit.cc",
  "koan-site": "koan.rocks",
  "koan-push-relay": "push.koan.rocks",
  "koan-demo": "demo.koan.rocks",
  "koan-kit": "kit.koan.rocks",
  "koan-ui": "ui.koan.rocks",
  "mcp-gateway": "mcp.blit.cc",
  metrics: "dash.blit.cc",
  "radiosilence-site": "radiosilence.dev",
  "sbr-site": "sbr.blit.cc",
  // Deliberately not on blit.cc: FortiGuard rates it "Other Adult Materials",
  // so a filtered network — exactly the network a VPN profile is wanted on —
  // blocks the device from fetching its own subscription.
  "singbox-profiles": "p.radiosilence.dev",
  slsk: "slsk.blit.cc",
  transmet: "transmetropolitan.blit.cc",
  tubele: "tubele.blit.cc",
};

/**
 * Projects served by GitHub Pages from their own repositories, each at
 * `<name>.radiosilence.dev`. This makes the DNS records alone: the repository's
 * Pages settings name the same domain, which is what has GitHub issue its
 * certificate and redirect `radiosilence.github.io/<name>/` to it.
 *
 * Remove a name here before its Pages site is taken down. A record left pointing
 * at GitHub lets any other account serve a site at that name.
 *
 * radiosilence.github.io itself must never be given a custom domain: GitHub then
 * redirects every project beneath it, and sbr-site proxies sbr's OpenWrt feeds
 * from there.
 */
export const pagesSites = [
  "bpp-sun",
  "gentlemen",
  "rickyisms",
  "rushey-sun",
  "silo",
  "slowhorses",
  "tubele-solver",
].map((name) => `${name}.radiosilence.dev`);

export const cloudflare = CloudflareConfSchema.parse({
  accountId: "365e5168438376dc99d7ee2aedef4624",
  apiToken: secrets.cloudflareApiToken,
});

export const traefik = TraefikConfSchema.parse({ acmeEmail: "jc@blit.cc" });

export const gateway = GatewayConfSchema.parse({
  // sympathy. cx33: 4 vCPU / 8GB, x86 like the box already running, so the last
  // resize was in place — the IP and the on-box REALITY key survived and no
  // client profile had to change. CAX (ARM) was the plan until it turned out to
  // be unavailable in every location.
  name: "sympathy",
  country: "DE",
  location: "nbg1",
  serverType: "cx33",
  // The cluster lives here: one `pulumi up` creates the box, installs k3s,
  // reads its kubeconfig and deploys into it.
  //
  // Cilium's version must match the k8s minor, and parsing enforces it against
  // CILIUM_K8S_SUPPORT — take a new row from Cilium's own requirements doc for
  // that branch rather than from memory. Outside the tested range you are
  // relying on Kubernetes' backward compatibility rather than on anything
  // tested, and the failure is a cluster that comes up healthy and moves no
  // packets. Both values reach the fleet from here: version via an upgrade
  // Plan, ciliumVersion via Helm. The pins are in `versions.ts`, where the
  // version updater moves their patches.
  k3s: {
    version: VERSIONS.k3s,
    ciliumVersion: VERSIONS.cilium,
    gatewayAddress: { ip: "10.99.0.1", mode: "prepare" },
  },
  // xray shares :443; traffic that doesn't match a client falls back to `dest`
  // (Traefik's local https port), so real visitors still get the site.
  //
  // The first server name is one of ours that Traefik serves with its own
  // Let's Encrypt certificate. koan.rocks resolves to this box, so SNI, address
  // and certificate agree, and a probe sending that SNI gets the real kōan
  // website rather than Traefik's default certificate. Being first, it is the
  // client's default.
  //
  // Not just any of our names. Content-filtering middleboxes decide what to
  // TLS-intercept from the SNI's reputation category, and a sparse personal
  // domain is one bad rating away from having every REALITY handshake forged
  // out from under it — blit.cc is rated "Other Adult Materials" by FortiGuard,
  // which killed the tunnel on every filtered guest network. koan.rocks is a
  // separate domain with an ordinary product site behind it.
  //
  // The borrowed names after it are for picking by hand, on a network that
  // forges or blocks koan.rocks; China does not block them, as it does Google
  // and VK. On a hosting address they are also the mark of a proxy: Traefik
  // cannot present their certificates, and Xray itself warns against the first
  // two. So the automatic choice is koan.rocks alone (`autoNames`), and where
  // that fails the client moves to Hysteria2 or the other entry. See
  // docs/architecture.md.
  xray: {
    serverNames: [
      hostnames["koan-site"],
      "www.microsoft.com",
      "www.apple.com",
      "www.bing.com",
      "www.baidu.com",
    ],
    autoNames: "first",
    dest: "127.0.0.1:8443",
    // XHTTP behind Cloudflare, for when this address is blocked outright; see
    // docs/architecture.md, "CDN-fronted XHTTP". Under dither.win because
    // that zone already has Cloudflare verify the origin's certificate
    // (`createCdnCache`), which this entry requires.
    xhttp: { hostname: "upload.dither.win" },
    altPorts: REALITY_ALT_PORTS,
    xhttpRealityPort: XHTTP_REALITY_PORT,
  },
  // Hysteria2 (QUIC/UDP) on 443/udp — the fast, loss-tolerant daily driver.
  // Empty and present anyway: the key is what deploys it, and everything about
  // it defaults.
  hysteria: { hop: { from: 50000, to: 59999 } },
  // Joins the VPS to the tailnet so clients can reach 100.x over the tunnel.
  tailnet: { hostname: "sympathy" },
});

/** Pure VPN boxes in other locations, outside the cluster. None at present. */
export const edges: z.infer<typeof EdgeConfSchema>[] = [];

/**
 * VPN entries on other providers' boxes, joined to the cluster.
 *
 * kratt is a V.PS (xTom) VPS in Tallinn on xTom's own network (AS3214), so an
 * entry survives a block or throttle of Hetzner's ranges as a whole. Estonia
 * is among the highest-scoring countries in Freedom on the Net.
 *
 * Its REALITY presents its own website, on the gateway's terms: the site's name
 * is the automatic choice, and the borrowed names are left in the picker.
 */
export const entryNodes = z.array(EntryNodeConfSchema).parse([
  {
    name: "kratt",
    host: "185.194.53.190",
    country: "EE",
    installed: "2026-11-30",
    reality: {
      altPorts: REALITY_ALT_PORTS,
      xhttpRealityPort: XHTTP_REALITY_PORT,
      dest: ENTRY_SITE_DEST,
      autoNames: "first",
      serverNames: [
        "queensheadstratford.london",
        "www.microsoft.com",
        "www.apple.com",
        "www.bing.com",
        "www.baidu.com",
      ],
    },
    site: {
      hostname: "queensheadstratford.london",
      redirect: "https://www.craftunionpubs.com/pubs/queens-head-stratford",
    },
  },
]);

/**
 * Egress exit nodes — ss-rust on the machine whose IP you want to leave from,
 * selectable in the client as `exit-<name>`. Every machine is one, so any entry
 * can leave by any of them: lady for a consumer ISP's address, which no
 * datacentre range can be, and each entry node for its own, so that entering
 * by one and leaving by another is a choice in the picker.
 *
 * `server` is the machine's tailnet address — how an entry reaches a box
 * behind NAT with no forwarded port, and the only address an exit listens on
 * that the firewalls let through. Pinned rather than stable: a re-registration
 * moves it and the exit then dials nobody with everything still reporting
 * healthy, so it is re-read from `kubectl get node <name> -o wide` when that
 * happens.
 *
 * `node` is the machine this program marks with `nodeLabel`, over the API
 * rather than SSH. Marking it is the whole deployment: the DaemonSet controller
 * watches Nodes, so the exit appears within a second and vanishes if the label
 * goes. The port is derived from the name; set `port` only to break a clash.
 */
export const exits = z.array(ExitConfSchema).parse([
  {
    name: "lady",
    country: "GB",
    node: "lady",
    nodeLabel: VPN_EXIT_LABEL,
    server: "100.74.66.121",
  },
  {
    name: "sympathy",
    country: "DE",
    node: "sympathy",
    nodeLabel: VPN_EXIT_LABEL,
    server: "100.78.67.16",
  },
  {
    name: "kratt",
    country: "EE",
    node: "kratt",
    nodeLabel: VPN_EXIT_LABEL,
    server: "100.124.216.79",
  },
]);

const MAIL_MODULES = ["fastmail", "bluesky"] as const;

export const zones = ZonesConfSchema.parse([
  {
    name: "blit.cc",
    zoneId: "8aa9988e3df6b6a6ab4e4e6dbc3a2451",
    modules: MAIL_MODULES,
  },
  {
    name: "radiosilence.dev",
    zoneId: "3373ad7c3dc3104e7aeab31c1176e684",
    modules: MAIL_MODULES,
  },
  {
    name: "buttholes.live",
    zoneId: "1115a1e5006523692d61e49e672f6df0",
    modules: MAIL_MODULES,
  },
  {
    // Mail only: support@ is the one address GrogLog publishes, on Fastmail so
    // replies go out from it too. No Bluesky handle.
    name: "groglog.io",
    zoneId: "ca4fb3c87bb16171c80f339cb40e6350",
    modules: ["fastmail"],
  },
  {
    // The kōan music player's website, at the apex, and mail through Fastmail.
    // No id: registered through Cloudflare, so the zone already exists and is
    // looked up by name.
    name: "koan.rocks",
    modules: ["fastmail"],
  },
  {
    // dither, at the apex. Registered through Cloudflare, so looked up by name.
    name: "dither.win",
    modules: [],
  },
  {
    // kratt's own website: a redirect to the pub's page. It shares no domain
    // with the gateway's names or the profiles.
    name: "queensheadstratford.london",
    modules: [],
  },
]);

export const fastmail = FastmailConfSchema.parse({
  mxDomain: "smtp.messagingengine.com",
  dkimDomain: "dkim.fmhosted.com",
  dkimSubdomain: "_domainkey",
  dmarcSubdomain: "_dmarc",
  dmarcAggEmail: "dmarc-agg@blit.cc",
  dmarcPolicy: "reject",
  spfDomain: "spf.messagingengine.com",
});

export const bluesky = BlueskyConfSchema.parse({
  did: "did:plc:d32vuqlfqjttwbckkxgxgbgl",
});

export const tailnet = TailnetAccountConfSchema.parse({
  authKey: secrets.tailnetAuthKey,
  magicdnsSuffix: "zonkey-jazz.ts.net",
  name: "zonkey-jazz.ts.net",
  oauth: secrets.tailnetOauthClientSecret && {
    clientId: "kwGpaNTK9Y11CNTRL",
    clientSecret: secrets.tailnetOauthClientSecret,
  },
  // Not derivable: Tailscale identities appear nowhere else, and
  // `traefik.acmeEmail` happening to hold the same address is a coincidence.
  tagOwners: ["jc@blit.cc"],
  // Advertised by nodes this stack does not provision. A tag missing from the
  // policy is not cosmetic: a node cannot advertise one it does not define, so
  // it fails to join.
  extraTags: ["tag:ci"],
});

/**
 * Shared account: the sing-box profile server notifies on change, mariastew
 * when a download finishes. Absent → neither sends anything, which both treat
 * as normal rather than as an error.
 */
export const telegram =
  secrets.telegramBotToken && secrets.telegramChatId
    ? TelegramConfSchema.parse({
        botToken: secrets.telegramBotToken,
        chatId: secrets.telegramChatId,
      })
    : undefined;

/**
 * The login screen, at the hostname Hydra already stands at and split from it
 * by path. Beside `traefik` rather than among the services for the same reason:
 * traefik cannot be a service because it is what publishes them, and this
 * cannot because it is what authenticates for them.
 */
export const auth = AuthConfSchema.parse({
  node: CLOUD_NODE,
  github: {
    clientId: "Ov23lig1BPAzKe4qmT4F",
    clientSecret: secrets.githubClientSecret,
    allowed: ["radiosilence", "mike-keefe", "bambalooni"],
  },
});
