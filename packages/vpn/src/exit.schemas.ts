import * as z from "zod";
import { Port } from "@jaritanet/k8s";

/** An ISO 3166-1 alpha-2 country code, e.g. `GB`. */
export const CountryCode = z
  .string()
  .regex(/^[A-Z]{2}$/, "must be an ISO 3166-1 alpha-2 code, e.g. GB");

/**
 * A selectable egress exit node: an ss-rust server whose IP the traffic leaves
 * from. The whole point is the address it presents, so an exit is pinned to a
 * machine and dialled at that machine's own address.
 *
 * The built-in hostname label selects the exit when the machine joins.
 * This keeps the profile deployable while the node is absent.
 *
 * `server` is where an entry dials the exit — its tailnet address, since the
 * home node has no inbound port. An address rather than a name because it
 * resolves at the *entry* end of a detour, where MagicDNS does not exist: the
 * client's resolvers are all tunnelled and the gateway's unbound knows nothing
 * of the tailnet.
 *
 * That makes a tailnet a hard requirement of the exit axis, not a nicety: an
 * entry's membership is gated on `tailnet.authKey`, and an entry without one
 * reaches no exit at all while the profile goes on offering every pair. Asserted
 * in main rather than left to be discovered.
 *
 * An exit can only run on a **cluster node**, since it is a DaemonSet. Every
 * entry node is one (the gateway, and the entry nodes on other providers'
 * boxes), so any of them can also be an exit, and any entry composes with any
 * exit. Edges are standalone boxes with systemd transports that never join, so
 * they cannot; nor can a NATed home node ever be an entry.
 *
 * It is **pinned, not stable**. A tailnet address survives reboots but not a
 * re-registration: sympathy's moved from `100.69.78.57` to `100.78.67.16` when
 * its identity left the DaemonSet's Secret for systemd state. Re-auth, node
 * deletion or state loss on an exit node does the same, and the failure is
 * quiet — the DaemonSet stays healthy and the profile stays valid while the
 * entry dials an address nobody answers on. So it is updated by hand, from
 * `kubectl get node <name> -o wide`, whenever that happens.
 *
 * Reading it from the Node's `InternalIP` would be self-correcting (a seeded
 * agent joins with `--node-ip=$(tailscale ip -4)`, so the value is already
 * there) and was deliberately not done: it makes every preview depend on that
 * Node object existing, which puts the *gateway's* deploy behind a home box
 * being in the cluster. On a cluster rebuild, where the gateway is the thing
 * being restored and the home node has not rejoined yet, that is the wrong
 * failure.
 *
 * `country` is where the address is, as an ISO 3166-1 alpha-2 code; the picker
 * shows it as a flag beside the tag.
 *
 * `name` drives the picker tag (`exit-<name>`) and the resource names. `port`
 * is the host port on the exit node (pure plumbing); leave it unset and it is
 * derived deterministically from the name at deploy time. Only set it to
 * resolve a rare name-hash collision.
 */
export const ExitConfSchema = z.object({
  country: CountryCode.optional(),
  method: z.string().default("aes-256-gcm"),
  name: z.string(),
  node: z.string(),
  port: Port.optional(),
  server: z.ipv4(),
});
