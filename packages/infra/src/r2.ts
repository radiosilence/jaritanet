import { createHash } from "node:crypto";
import * as cloudflare from "@pulumi/cloudflare";
import * as pulumi from "@pulumi/pulumi";

const PERMISSION = "Workers R2 Storage Bucket Item Write";

/**
 * Makes R2 buckets, each with an S3 credential for its objects and nothing else.
 *
 * The state's bucket is not made here, since the stack cannot run without it.
 */
export function createR2(accountId: string) {
  const permission = cloudflare
    .getAccountApiTokenPermissionGroupsListOutput({ accountId })
    .results.apply((results) => {
      const group = results.find(({ name }) => name === PERMISSION);
      if (!group) throw new Error(`Cloudflare has no "${PERMISSION}"`);
      return group.id;
    });

  return (name: string, options: pulumi.CustomResourceOptions = {}) => {
    const bucket = new cloudflare.R2Bucket(
      name,
      { accountId, name, location: "weur" },
      // Only a hint when it is made, and read back in another form.
      { ...options, ignoreChanges: ["location"] },
    );
    const token = new cloudflare.AccountToken(
      name,
      {
        accountId,
        name: `${name}-store`,
        policies: [
          {
            effect: "allow",
            permissionGroups: [{ id: permission }],
            resources: pulumi.jsonStringify({
              [`com.cloudflare.edge.r2.bucket.${accountId}_default_${name}`]:
                "*",
            }),
          },
        ],
      },
      { dependsOn: [bucket] },
    );
    return {
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      region: "auto",
      bucket: name,
      // R2 derives a token's S3 credential from it: its id, and the SHA-256 of
      // its value.
      accessKeyId: token.id,
      secretAccessKey: pulumi.secret(
        token.value.apply((value) =>
          createHash("sha256").update(value).digest("hex"),
        ),
      ),
    };
  };
}

export type R2Bucket = ReturnType<ReturnType<typeof createR2>>;
