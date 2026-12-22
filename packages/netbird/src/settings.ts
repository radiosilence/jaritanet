import * as z from "zod";

/**
 * How long a device that signed in through the browser stays on the mesh before
 * it has to again. Long enough not to be a daily prompt, and bounded so that a
 * lost device drops off by itself. Peers enrolled with a setup key never expire.
 */
export const settings = {
  peer_login_expiration_enabled: true,
  peer_login_expiration: 30 * 24 * 60 * 60,
};

export const Accounts = z.tuple([
  z.object({ id: z.string(), settings: z.looseObject({}) }),
]);

/**
 * What to write so that the live settings match `settings`, or undefined when
 * they do. NetBird takes them all at once and clears most of those left out, so
 * this keeps every live one, known here or not. The Terraform provider's resource
 * sends only those it knows, which is why it is not used.
 */
export function settingsUpdate(live: Record<string, unknown>) {
  const changed = Object.entries(settings).filter(
    ([name, value]) => live[name] !== value,
  );
  if (changed.length === 0) return undefined;
  return {
    names: changed.map(([name]) => name),
    settings: { ...live, ...settings },
  };
}
