import * as z from "zod";
import { sniLabel } from "./reality.ts";
import { Hostname, HostPort, Port } from "@jaritanet/k8s";

/**
 * Xray-core (VLESS-Vision-REALITY) on the entry node, sharing :443 with
 * whatever fronts the node's own site. Traffic that doesn't match a client is
 * relayed to `dest`; matched clients are proxied out.
 *
 * `serverNames` are the SNIs the inbound accepts. A name that `dest` serves
 * with its own certificate is the strongest identity: SNI, address and
 * certificate then agree for a passive observer and an active probe alike. Not
 * every own name qualifies — content filters intercept by the SNI's reputation
 * category, and a sparse or mis-rated domain gets every handshake forged, so
 * the own name has to be one with an ordinary site behind it. Borrowed names,
 * whose certificate `dest` cannot present, cover the networks where it fails.
 *
 * It is a list because no single identity is safe everywhere, and the ways
 * they fail don't overlap: a category filter forges whatever it rates as
 * adult, while a national firewall blocks the big names outright — Google is
 * camouflage in a British pub and blocked in China, where Microsoft and Apple
 * are not. The client gets one outbound per name. First entry is the client's
 * default. Keys, shortIds and `dest` are shared across all of them. Distinct
 * first labels, since those name the client outbounds.
 *
 * `autoNames` is which of them the client tries by itself. `all` lets it settle
 * on whatever works on the network it is on. `first` keeps to the first name
 * and leaves the others to be picked by hand, for a node whose first name is
 * its own: every borrowed name tried is a large company's name sent to an
 * address that is not that company's, which is what a scan or a filter that
 * compares the two looks for.
 *
 * `dest` defaults to Traefik's local https port; point it at an external
 * "host:port" to use a different backend.
 *
 * `xhttp`, absent by default, adds a second VLESS inbound on XHTTP for a CDN to
 * front: `hostname` is the CDN-facing name, which Traefik routes on a secret
 * path to `port` on this node. Only the pod form (createXray) implements it,
 * since it needs Traefik beside it. See docs/architecture.md, "CDN-fronted
 * XHTTP".
 */
export const XrayConfSchema = z.object({
  autoNames: z.enum(["all", "first"]).default("all"),
  dest: HostPort.default("127.0.0.1:8443"),
  serverNames: z
    .array(z.string())
    .min(1)
    .refine((names) => new Set(names.map(sniLabel)).size === names.length, {
      message: "serverNames must have distinct first labels",
    }),
  xhttp: z
    .object({
      hostname: Hostname,
      port: Port.default(10443),
    })
    .optional(),
  /**
   * More TCP ports the same REALITY inbound listens on, beside 443. A block
   * aimed at TCP/443 alone (the GFW reset every TCP/443 flow for 74 minutes on
   * 2025-08-20; Russia's REALITY policing is per port) leaves these. The client
   * gets them for the first server name only, so the picker grows by a port,
   * not by every name times every port.
   */
  altPorts: z.array(Port).default([]),
  /**
   * A TCP port for VLESS over XHTTP with REALITY, beside the Vision inbound:
   * the same keys, names and users. It is the only direct TCP entry that
   * multiplexes, since Vision cannot. Many application connections share a
   * few long-lived ones, which is what a rule counting parallel handshakes to
   * one address misses and what Xue et al. (USENIX Security 2024) found blunts
   * TLS-in-TLS classification best. XHTTP pads its requests by default, and
   * the client varies how long it reuses a connection (XMUX). The client gets
   * it for the first server name.
   */
  xhttpRealityPort: Port.optional(),
});
