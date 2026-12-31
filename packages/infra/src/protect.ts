import * as pulumi from "@pulumi/pulumi";

/**
 * What a deploy may neither replace nor delete, as `type::name`.
 *
 * Each holds something no later deploy can make again. `pulumi up` previews
 * before it changes anything and a protected replacement fails that preview, so
 * a deploy that would lose one of these stops with nothing touched.
 *
 * To replace or delete one deliberately, deploy the removal of its line first,
 * make the change in the next deploy, and then put the line back. Both in one
 * deploy can still be refused: Pulumi checks a deletion, and a replacement
 * forced by something the resource depends on, against the flag in the state.
 * For the gateway that means the lines of the namespace and the claim too.
 * Bumping `credentialRotation` needs those of `singbox-slug` and
 * both REALITY seeds.
 *
 * One list rather than an option at each call, because some of these are made
 * inside published packages.
 */
const PROTECTED = new Set([
  // The machine, its address, which goes when it does, and its disk: the
  // cluster's datastore and every service state directory on the VPS.
  "hcloud:index/server:Server::gateway",
  // Hetzner installs it only when it creates a server, so a new key means a new
  // server. It is also how the program reaches the entry nodes.
  "tls:index/privateKey:PrivateKey::gateway-ssh-key",

  // Deleting a namespace deletes everything in it, the claim below included. A
  // replaced Kubernetes provider replaces it too, so this stops that as well.
  "kubernetes:core/v1:Namespace::jaritanet",
  // The database of Hydra and the MCP gateway. Its volume's reclaim policy is
  // Delete.
  "kubernetes:core/v1:PersistentVolumeClaim::mcp-gateway-postgres-pvc",

  // dïther's images, which are nowhere else.
  "cloudflare:index/r2Bucket:R2Bucket::jaritanet-dither",
  // Backups of what was only on a Mac.
  "cloudflare:index/r2Bucket:R2Bucket::agent-backups",

  // Keys that stored data is encrypted with, and the password that database
  // was created with.
  "random:index/randomPassword:RandomPassword::mcp-gateway-pg",
  "random:index/randomPassword:RandomPassword::mcp-gateway-hydra-system",
  "random:index/randomBytes:RandomBytes::mcp-gateway-token-enc",
  "random:index/randomBytes:RandomBytes::slsk-seal-key",

  // Keys behind what clients already hold: dïther's invites, the push relay's
  // registrations, and the VPN profiles with the address they refresh from.
  "random:index/randomBytes:RandomBytes::dither-signing-key",
  "random:index/randomBytes:RandomBytes::koan-push-relay-token-key",
  "random:index/randomBytes:RandomBytes::koan-push-relay-handle-key-1",
  "random:index/randomBytes:RandomBytes::xray-reality-seed",
  "random:index/randomBytes:RandomBytes::kratt-xray-reality-seed",
  "random:index/randomString:RandomString::singbox-slug",
  "tls:index/privateKey:PrivateKey::hysteria-key",
  "tls:index/privateKey:PrivateKey::kratt-hysteria-key",
]);

/** Call before the first resource: it applies only to those made after it. */
export function protectIrreplaceable() {
  pulumi.runtime.registerStackTransformation(({ type, name, props, opts }) =>
    PROTECTED.has(`${type}::${name}`)
      ? { props, opts: pulumi.mergeOptions(opts, { protect: true }) }
      : undefined,
  );
}
