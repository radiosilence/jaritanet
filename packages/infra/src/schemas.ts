/**
 * The shapes `stack.ts` states its values in.
 *
 * Every schema describing a *component* lives with that component, in its own
 * package. What is left here is the part that only exists because it is
 * composed — a gateway is a Hetzner box plus transports plus a control plane,
 * and no single package owns that sentence.
 *
 * These stopped being a config parser when the config became TypeScript. What
 * they still do is the part a type cannot: apply defaults, and enforce
 * relationships — that `k3s.version` and `k3s.ciliumVersion` are a tested pair,
 * that no two REALITY server names share a first label.
 */
import {
  BlueskyConfSchema,
  FastmailConfSchema,
  ZonesConfSchema,
} from "@jaritanet/dns";
import { AuthConfSchema as AuthComponentConfSchema } from "@jaritanet/auth";
import { K3sConfSchema } from "@jaritanet/hetzner";
import { TraefikConfSchema } from "@jaritanet/ingress";
import {
  CountryCode,
  ENTRY_SITE_DEST,
  EntrySiteConfSchema,
  ExitConfSchema,
  HysteriaConfSchema,
  XrayConfSchema,
} from "@jaritanet/vpn";
import * as z from "zod";
import { Hostname, HostPort } from "@jaritanet/k8s";

export {
  BlueskyConfSchema,
  ExitConfSchema,
  FastmailConfSchema,
  TraefikConfSchema,
  ZonesConfSchema,
};

export const CloudflareConfSchema = z.object({
  accountId: z
    .string()
    .regex(/^[0-9a-f]{32}$/, "must be a 32-character Cloudflare account id"),
  /**
   * Edits DNS, for the TXT records Traefik writes to answer Let's Encrypt's
   * DNS-01 challenge. The Cloudflare provider has one of its own, which it reads
   * from `CLOUDFLARE_API_TOKEN` itself and which must not reach the cluster.
   */
  traefikToken: z.string().min(1),
});

/**
 * A Telegram bot for notifications, shared by whatever wants to send one.
 *
 * Its own schema rather than inline on a single service field because it now
 * has more than one consumer — see `telegram` in stack.ts.
 */
export const TelegramConfSchema = z.object({
  botToken: z.string(),
  chatId: z
    .string()
    .regex(/^-?\d+$/, "must be a Telegram chat id (an integer)"),
});

export const GatewayConfSchema = z.object({
  /**
   * Bump to reissue the VPN's credentials: REALITY keypairs, shortIds and
   * per-user UUIDs, and hysteria's obfs and per-admin passwords, but not its TLS
   * keys.
   *
   * Revocation needed a mechanism. Removing a user from `vpnUsers` drops *their*
   * credential, but nothing reissued the shared ones, so a profile leaking —
   * the URL is unauthenticated and the whole credential set is in the body —
   * had no answer short of editing Pulumi state by hand. This is that answer:
   * one value, every secret behind it, and the new profiles delivered by the
   * run that changes it.
   *
   * The profile slug rotates off this value too, which moves the URLs — but a
   * moved URL only hides the new profile. The leaked credentials keep working
   * until the secrets behind them are reissued, which is what this does.
   *
   * Three of those secrets are listed in `protect.ts`, which says how to replace
   * what it lists.
   */
  credentialRotation: z.string().default("1"),
  /** The one host key a deploy accepts from the box; see host-keys.ts. */
  hostKey: z.string(),
  /** Where the box is, as a flag on its entry in the picker. */
  country: CountryCode.optional(),
  hysteria: HysteriaConfSchema.optional(),
  /**
   * What the box is called — in Hetzner, and as the node it registers.
   *
   * Separate from the Pulumi resource name, which stays `gateway` so the state
   * mapping survives a rename. The machine can be called whatever it is; the
   * slot it fills is still "the gateway".
   */
  name: z.string().default("sympathy"),
  image: z.string().default("ubuntu-26.04"),
  /** Required: the gateway is the box that provides the cluster. */
  k3s: K3sConfSchema,
  location: z.string().default("nbg1"),
  serverType: z.string().default("cx23"),
  xray: XrayConfSchema.optional(),
});

/**
 * A VPN entry on a box at another provider, joined to the cluster as a k3s
 * agent over SSH.
 *
 * Unlike an edge it is a node: its transports are the cluster's own DaemonSets,
 * labelled onto it like the gateway's, it can host an exit, it reports to the
 * metrics stack, and k3s upgrades and patching reach it like any other node. A
 * taint reserves it for the VPN, so nothing else is ever scheduled onto a box
 * that exists to be an entry.
 *
 * `host` is the box's public IPv4 address. Its root `authorized_keys` must hold
 * the gateway's public key before the first deploy; it may run Ubuntu or
 * Debian. `name` is the node, its NetBird peer and the `<name>.<zone>`
 * record. `reality` is what the node's REALITY presents: a
 * `dest`, and the server names to accept for it. A node with a `site` presents
 * that; without one nothing on the box serves a site, and `dest` is external.
 * Only names `dest` serves with its own
 * certificate pass an active probe; the others are borrowed, on the same terms
 * as the gateway's.
 */
export const EntryNodeConfSchema = z
  .object({
    country: CountryCode,
    host: z.ipv4(),
    /** The one host key a deploy accepts from the box; see host-keys.ts. */
    hostKey: z.string(),
    /** The box's IPv6 address, null when it has none; see `Hosts`. */
    ipv6: z.ipv6().nullable(),
    /**
     * When the box's operating system was installed. The deploy cannot see a
     * reinstall at the same address, so after one this changes and every step
     * runs again on the fresh box, which then rejoins as the same node.
     */
    installed: z.iso.date(),
    name: z.string().regex(/^[a-z][a-z0-9-]*$/, "must be a node name"),
    reality: XrayConfSchema.pick({
      altPorts: true,
      autoNames: true,
      serverNames: true,
      xhttpRealityPort: true,
    })
      .extend({ dest: HostPort.default("www.microsoft.com:443") })
      .default({
        altPorts: [],
        autoNames: "all",
        dest: "www.microsoft.com:443",
        serverNames: [
          "www.microsoft.com",
          "www.apple.com",
          "www.bing.com",
          "www.baidu.com",
        ],
      }),
    /**
     * Whether a deploy goes on while the node is down. Any other node is core,
     * and stops one: see `requireCoreNodes`.
     */
    satellite: z.boolean().default(false),
    /** A website the node serves itself, for `reality.dest` to name. */
    site: EntrySiteConfSchema.optional(),
    zone: Hostname.default("radiosilence.dev"),
  })
  // The site is reachable only through REALITY, and a name is convincing only
  // beside the certificate for it, so each is wrong without the other.
  .refine(
    ({ reality, site }) =>
      site
        ? reality.dest === ENTRY_SITE_DEST &&
          reality.serverNames[0] === site.hostname
        : reality.dest !== ENTRY_SITE_DEST,
    "a site needs `reality.dest` at it and its hostname first in `reality.serverNames`, and that `dest` needs a site",
  );

/**
 * A standalone VPN edge box — hy2 + REALITY, no reverse proxy.
 *
 * Unlike the primary gateway it fronts no home services, which is exactly why
 * its REALITY decoy can point at a real EXTERNAL site: there's no own-site to
 * break by forwarding probe traffic away. `name` drives everything — the
 * `<name>.<zone>` A record clients connect to and the per-instance Pulumi
 * resource names.
 */
export const EdgeConfSchema = z.object({
  hysteria: HysteriaConfSchema.default({
    altPorts: [3478, 4500],
    port: 443,
    sni: "www.bing.com",
  }),
  /**
   * An Ubuntu or Debian box that already exists at another provider, by IPv4 address,
   * in place of a Hetzner server made here; `image`, `location` and
   * `serverType` then do not apply. Its root `authorized_keys` must hold the
   * gateway's public key before the deploy that adds it.
   */
  host: z.ipv4().optional(),
  /** The one host key a deploy accepts from the box; see host-keys.ts. */
  hostKey: z.string(),
  /** That box's IPv6 address, if it has one; see `Hosts`. */
  ipv6: z.ipv6().optional(),
  image: z.string().default("ubuntu-26.04"),
  location: z.string().default("hel1"),
  name: z.string(),
  reality: z
    .object({
      dest: HostPort.default("www.microsoft.com:443"),
      serverName: Hostname.default("www.microsoft.com"),
    })
    .default({
      dest: "www.microsoft.com:443",
      serverName: "www.microsoft.com",
    }),
  serverType: z.string().default("cx23"),
  zone: Hostname.default("radiosilence.dev"),
});

/**
 * The identity provider, and the OAuth app it authenticates people against.
 *
 * The app is this deployment's rather than the component's — it needs *some*
 * upstream, and which one is a fact about who runs it — so it is extended on
 * here exactly as the MCP gateway's is, and the package keeps knowing nothing
 * about jaritanet.
 *
 * `clientId` and `allowed` stay plain deliberately. Marking `allowed` secret
 * makes Pulumi redact the literal string from all output, which mangles every
 * path containing it.
 */
export const AuthConfSchema = AuthComponentConfSchema.extend({
  github: z
    .object({
      allowed: z.array(z.string()).default([]),
      clientId: z.string(),
      clientSecret: z.string(),
    })
    .optional(),
}).strict();
