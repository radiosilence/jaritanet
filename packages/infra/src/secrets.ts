/**
 * The stack's secrets, from 1Password.
 *
 * Each is a field of the `pulumi` item in the JARITANET vault, and nothing
 * secret is committed, not even as ciphertext. `mise run pulumi` reads the
 * item and passes its `secrets` section here as one JSON object in
 * `JARITANET_SECRETS`, keyed by field name; it exports the `env` section as
 * environment variables, which is where the providers read their own tokens.
 *
 * The values are plain strings, so one Zod parse validates them all. A use site
 * wraps its value in `pulumi.secret` before a resource sees it, because the
 * engine encrypts in the state only what is marked secret, and redacts in its
 * output only that.
 */
import * as z from "zod";

const SecretsSchema = z.strictObject({
  /** Handed to Traefik for the DNS-01 challenge. It is the Cloudflare
   *  provider's token too, which the provider reads from
   *  `CLOUDFLARE_API_TOKEN` itself, so 1Password holds it once. */
  cloudflareApiToken: z.string().min(1),
  /** The OAuth app the identity provider authenticates people against. */
  githubClientSecret: z.string().min(1),
  /**
   * Manages the Tailscale policy that keeps emergency SSH to lady open; see
   * recovery-access.ts. Absent → the policy stays as it is.
   */
  tailnetOauthClientSecret: z.string().optional(),
  telegramBotToken: z.string().optional(),
  telegramChatId: z
    .string()
    .regex(/^-?\d+$/, "must be a Telegram chat id (an integer)")
    .optional(),
  /**
   * The Soulseek account the client logs in with at start, so it is sharing
   * before anyone asks it anything. Absent → it waits for credentials from
   * the MCP gateway or its own UI.
   */
  slskUsername: z.string().optional(),
  slskPassword: z.string().optional(),
  /**
   * The one password the Transmetropolitan reader asks for, and a classic
   * token with `read:packages` the cluster pulls its private image with. Both
   * absent → it is not deployed.
   */
  transmetPassword: z.string().optional(),
  transmetPullToken: z.string().optional(),
  /** Discogs personal access token, for slsk's importer (sift) and metamuse. */
  discogsToken: z.string().optional(),
  /** AcoustID application key: slsk's importer identifies folders by fingerprint. */
  acoustidClient: z.string().optional(),
  /**
   * koan's APNs auth key (the `.p8`, PEM), for the koan server to reach its
   * iOS app once iOS has suspended it. Absent → phones are reached only while
   * their app is linked.
   */
  koanApnsKey: z.string().optional(),
  /**
   * Written by `mise run pictures:setup`: the R2 credential for the bucket koan
   * keeps artists' pictures in. Both absent → koan keeps them in a folder.
   */
  koanPicturesKeyId: z.string().optional(),
  koanPicturesSecret: z.string().optional(),
  /**
   * Written by `mise run backups:setup`: the age public key NetBird's backups
   * are encrypted to, and the R2 credential that uploads them. All absent → no
   * backups.
   */
  backupRecipient: z.string().startsWith("age1").optional(),
  backupAccessKeyId: z.string().optional(),
  backupSecretAccessKey: z.string().optional(),
  /** Ubuntu Pro, for livepatch. Absent → patches still land on reboot. */
  ubuntuProToken: z.string().optional(),
  /** Comma-separated; a trailing `+` marks an admin. See `parseVpnUsers`. */
  vpnUsers: z.string().optional(),
});

/** Both or neither: a username alone logs in as nobody. */
const refineSlsk = (s: z.infer<typeof SecretsSchema>) =>
  !!s.slskUsername === !!s.slskPassword;

const refineBackups = (s: z.infer<typeof SecretsSchema>) =>
  !!s.backupRecipient === !!s.backupSecretAccessKey &&
  !!s.backupAccessKeyId === !!s.backupSecretAccessKey;

const refinePictures = (s: z.infer<typeof SecretsSchema>) =>
  !!s.koanPicturesKeyId === !!s.koanPicturesSecret;

const json = process.env.JARITANET_SECRETS;
if (json === undefined) {
  throw new Error(
    "JARITANET_SECRETS is not set: run Pulumi through `mise run pulumi`, which reads it from 1Password",
  );
}

export const secrets = SecretsSchema.refine(refineSlsk, {
  message: "slskUsername and slskPassword must be set together",
})
  .refine(refineBackups, {
    message: "a backup* secret is missing: run `mise run backups:setup` again",
  })
  .refine(refinePictures, {
    message:
      "a koanPictures* secret is missing: run `mise run pictures:setup` again",
  })
  .parse({
    ...JSON.parse(json),
    cloudflareApiToken: process.env.CLOUDFLARE_API_TOKEN,
  });
