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
 * The entry dials the exit at its NetBird IPv4 address.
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
