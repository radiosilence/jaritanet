import { createHash } from "node:crypto";
import * as cloudflare from "@pulumi/cloudflare";
import * as pulumi from "@pulumi/pulumi";

const PERMISSION = "Workers R2 Storage Bucket Item Write";

/**
 * The R2 bucket koan keeps artists' pictures in, and an S3 credential for its
 * objects and nothing else.
 *
 * It is private, and koan serves what is in it. It has no lock, expiry or
 * backup: koan drops pictures itself to keep to its limit, and each can be
 * fetched again.
 *
 * `apiToken` makes buckets and tokens, so it is this provider's alone. The
 * stack's other Cloudflare token is also Traefik's, inside the cluster, where
 * one that can make tokens would be worth stealing.
 */
export function createPictureStore(accountId: string, apiToken: string) {
  const provider = new cloudflare.Provider("cloudflare-storage", {
    apiToken: pulumi.secret(apiToken),
  });
  const bucket = new cloudflare.R2Bucket(
    "koan-pictures",
    { accountId, name: "koan-pictures", location: "weur" },
    { provider, ignoreChanges: ["location"] },
  );
  const groups = cloudflare.getAccountApiTokenPermissionGroupsListOutput(
    { accountId },
    { provider },
  );
  const token = new cloudflare.AccountToken(
    "koan-pictures",
    {
      accountId,
      name: "koan-pictures-store",
      policies: [
        {
          effect: "allow",
          permissionGroups: [
            {
              id: groups.results.apply((results) => {
                const group = results.find(({ name }) => name === PERMISSION);
                if (!group)
                  throw new Error(`Cloudflare has no "${PERMISSION}"`);
                return group.id;
              }),
            },
          ],
          resources: pulumi.jsonStringify({
            [`com.cloudflare.edge.r2.bucket.${accountId}_default_koan-pictures`]:
              "*",
          }),
        },
      ],
    },
    { provider, dependsOn: [bucket] },
  );
  return {
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    region: "auto",
    bucket: bucket.name,
    // R2 derives a token's S3 credential from it: its id, and the SHA-256 of
    // its value.
    keyId: token.id,
    secret: pulumi.secret(
      token.value.apply((value) =>
        createHash("sha256").update(value).digest("hex"),
      ),
    ),
  };
}
