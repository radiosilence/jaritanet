import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** In OpenSSH's own format, because `ssh` reads the file too. */
const KNOWN_HOSTS = fileURLToPath(new URL("../known_hosts", import.meta.url));

/** Whether an OpenSSH public key is whole and of the type it says it is. */
function isPublicKey(type: string, base64: string) {
  const blob = Buffer.from(base64, "base64");
  // Length-prefixed fields to the end, the first of them the type.
  const fields: string[] = [];
  let at = 0;
  while (at + 4 <= blob.length) {
    const end = at + 4 + blob.readUInt32BE(at);
    fields.push(blob.toString("latin1", at + 4, end));
    at = end;
  }
  return at === blob.length && fields.length > 1 && fields[0] === type;
}

/**
 * The host key a deploy accepts from a server, which is its first line in
 * `known_hosts`.
 *
 * One key, because the command provider takes one and then offers the server
 * only that key's algorithm. A key of another type can therefore wait on a later
 * line, where only ssh uses it, until the provider supports it.
 *
 * `stack.ts` calls this as it loads, so a missing key stops the program before it
 * registers anything.
 */
export function hostKey(
  name: string,
  knownHosts = readFileSync(KNOWN_HOSTS, "utf8"),
) {
  const [, type, key] =
    knownHosts
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .find(([host]) => host === name) ?? [];
  if (!type || !key) {
    throw new Error(
      `packages/infra/known_hosts has no host key for ${name}. On ${name}, run "cat /etc/ssh/ssh_host_ed25519_key.pub", then add what it prints to that file on a line that starts with "${name} "`,
    );
  }
  if (!isPublicKey(type, key)) {
    throw new Error(
      `${name}'s line in packages/infra/known_hosts is not a whole ${type} public key`,
    );
  }
  return `${type} ${key}`;
}

/**
 * What makes `ssh` accept a server's keys in `known_hosts` and no other, at
 * whatever address it is reached.
 */
export const sshHostKeyOptions = (name: string) => [
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  `HostKeyAlias=${name}`,
  "-o",
  `UserKnownHostsFile="${KNOWN_HOSTS}"`,
  "-o",
  "GlobalKnownHostsFile=/dev/null",
];
