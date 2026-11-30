import * as z from "zod";

/**
 * Joins a node to the tailnet so it can relay client traffic into the mesh.
 * Clients route 100.64.0.0/10 through the hy2/reality tunnel and the node dials
 * those addresses locally over tailscale0 — no IP forwarding or subnet routing,
 * the box just has to be a member. Enabled only when an auth key is also
 * present. `tag` disables key expiry and drives ACLs; reuse `tag:server` so
 * existing tagOwners/grants apply.
 */
export const TailnetConfSchema = z.object({
  /**
   * `false` keeps tailscaled away from the host's resolver. Where there is no
   * systemd-resolved to hand a split configuration to, it rewrites
   * /etc/resolv.conf and every lookup on the box goes through MagicDNS, which
   * nothing here uses: the cluster and the exits address nodes by IP. Unset
   * leaves tailscaled's default.
   */
  acceptDns: z.boolean().optional(),
  hostname: z.string().default("jaritanet-gw"),
  // A node cannot advertise a tag the policy does not define, and the prefix
  // is what makes it a tag rather than a hostname.
  tag: z
    .string()
    .regex(/^tag:[a-z][a-z0-9-]*$/, "must be a tailnet tag, e.g. tag:server")
    .default("tag:server"),
});
