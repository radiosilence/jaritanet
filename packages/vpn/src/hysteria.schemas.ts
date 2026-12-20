import * as z from "zod";
import { Hostname, Port } from "@jaritanet/k8s";

/**
 * Hysteria2 (QUIC/UDP) on the entry node. Loss-tolerant congestion control
 * keeps it smooth on lossy/jittery links where the TCP-based Reality path melts
 * down; Salamander obfuscation hides the QUIC from DPI. `sni` is the
 * name in the self-signed cert that every profile pins, so no public CA is
 * involved.
 *
 * `altPorts` are additional listeners, and the point is that no single UDP
 * port survives every network. Inspecting middleboxes (FortiGate et al) block
 * QUIC on 443 as a matter of course — they cannot deep-inspect it, so they
 * force browsers back to TCP TLS. The alternates are ports a restrictive
 * network has to permit on purpose: 3478 is STUN, open wherever WhatsApp and
 * Teams calls work, and 4500 is IPsec NAT-T, open wherever staff VPNs work.
 * Regimes that block VoIP (Egypt, UAE, Saudi) invert it exactly — 3478 dies
 * first there and 443 lives — which is the argument for serving all of them
 * and letting the client's urltest find the survivor. Keep the list short:
 * each port is another probe on every switch and another row in the picker.
 */
export const HysteriaConfSchema = z
  .object({
    altPorts: z.array(Port).default([3478, 4500]),
    /**
     * A UDP port range redirected on each entry node to `port`, for port hopping:
     * the client moves its one QUIC connection to a new port in the range every
     * so often, so a block or throttle keyed on one destination port (the GFW's
     * QUIC residual block is) loses the flow instead of killing it. The server is
     * unchanged and still listens on `port` alone.
     */
    hop: z
      .object({ from: Port, to: Port })
      .refine((r) => r.from < r.to, "hop.from must be below hop.to")
      .optional(),
    port: Port.default(443),
    sni: Hostname.default("www.bing.com"),
  })
  .refine(({ altPorts, hop, port }) => {
    if (!hop) return true;
    // Mesh traffic arrives on the public interface too.
    return [port, ...altPorts, 41641, 41820].every(
      (p) => p < hop.from || p > hop.to,
    );
  }, "hop must not contain port, altPorts or mesh ports 41641 and 41820");
