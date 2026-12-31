import * as z from "zod";

const THIRTY_DAYS = 30 * 24 * 60 * 60;

/**
 * The account as it should be: parsing the live one puts each setting declared
 * here to its value and keeps the rest. NetBird takes all settings at once and
 * clears most of those left out, so one it adds later has to survive this. The
 * Terraform provider's resource sends only those it knows, which is why it is not
 * used.
 */
export const Accounts = z.tuple([
  z.looseObject({
    id: z.string(),
    settings: z.looseObject({
      // How long a device that signed in through the browser stays on the mesh
      // before it has to again. Bounded, so that a lost device drops off by
      // itself. Peers enrolled with a setup key never expire.
      peer_login_expiration_enabled: z.literal(true).catch(true),
      peer_login_expiration: z.literal(THIRTY_DAYS).catch(THIRTY_DAYS),
      // Traffic recorded today stays secret from a quantum computer built later.
      // Permissive, because strict cuts off a client without ML-KEM.
      pq_mlkem_mode: z.literal("permissive").catch("permissive"),
    }),
  }),
]);
