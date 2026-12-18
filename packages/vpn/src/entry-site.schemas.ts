import { Hostname } from "@jaritanet/k8s";
import * as z from "zod";

/**
 * An entry node's own website: `hostname`, answered with its own certificate
 * at the apex and under `www`, sending visitors on to `redirect`.
 */
export const EntrySiteConfSchema = z.object({
  hostname: Hostname,
  redirect: z.url({ protocol: /^https$/ }),
});
