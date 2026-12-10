#!/usr/bin/env -S node --experimental-strip-types --no-warnings
//MISE description="Make or repair what Pulumi needs before it can run: the state bucket and its token, the 1Password vault, and CI's service account"
//MISE depends=["setup"]
/**
 * Makes or repairs everything the stack needs before Pulumi can run. Each step
 * looks before it makes anything, so a second run changes nothing and a run
 * that stopped partway finishes the job.
 *
 * - The JARITANET vault, and in it the `pulumi` item `mise run pulumi` reads.
 * - `PULUMI_CONFIG_PASSPHRASE`, generated once and never replaced: the secrets
 *   in the state cannot be read without it.
 * - The R2 bucket named by the backend URL in `packages/infra/Pulumi.yaml`.
 * - An account API token that can read and write that bucket's objects and
 *   nothing else, kept as the S3 credentials R2 derives from it: the token's
 *   id, and the SHA-256 of its value.
 * - A service account that can only read the vault. Its token is the
 *   repository's one Actions secret, `OP_SERVICE_ACCOUNT_TOKEN`, and is kept in
 *   the `github-actions` item so a later run can set the secret again.
 *
 * Run it signed in as yourself: to 1Password through its app, to Cloudflare
 * with `cf auth login` (a login whose scopes include `account_api_tokens:create`
 * can create account tokens), and to GitHub with `gh auth login`. A service
 * account can create neither vaults nor service accounts.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import {
  VAULT,
  fieldValue,
  op,
  readItem,
  writeFields,
} from "../../scripts/onepassword.ts";

const REPOSITORY = "radiosilence/jaritanet";
const TOKEN = "jaritanet-state";
const SERVICE_ACCOUNT = "jaritanet-github-actions";
const PERMISSION = "Workers R2 Storage Bucket Item Write";
const NOTE =
  "Read by `mise run pulumi`: the env section is exported as environment variables, and the secrets section reaches packages/infra/src/secrets.ts.";

const say = (line: string) => console.error(`→ ${line}`);

if (process.env.OP_SERVICE_ACCOUNT_TOKEN) {
  throw new Error(
    "OP_SERVICE_ACCOUNT_TOKEN is set: run this signed in to 1Password as yourself, since a service account can create neither vaults nor service accounts",
  );
}

const url = /^backend:\s*\n\s+url:\s*(\S+)/m.exec(
  readFileSync("packages/infra/Pulumi.yaml", "utf8"),
)?.[1];
const backend = url === undefined ? undefined : new URL(url);
const bucket = backend?.host;
const account = /^https:\/\/([0-9a-f]{32})\.r2\.cloudflarestorage\.com$/.exec(
  backend?.searchParams.get("endpoint") ?? "",
)?.[1];
if (!bucket || !account) {
  throw new Error(
    "packages/infra/Pulumi.yaml names no R2 bucket and endpoint under backend.url",
  );
}

/** Runs `cf` against the account, and parses the JSON it prints. */
const cf = (args: string[]) => {
  const result = spawnSync("cf", args, {
    encoding: "utf8",
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: account },
  });
  if (result.status !== 0) {
    if (result.stderr.includes("[10042]")) {
      throw new Error(
        "R2 is not enabled on the account: turn it on in the Cloudflare dashboard (R2 Object Storage), then run this again",
      );
    }
    throw new Error(
      `cf ${args.slice(0, 3).join(" ")}: ${result.stderr.trim()}`,
    );
  }
  const out = result.stdout.trim();
  return out.startsWith("[") || out.startsWith("{") || out.startsWith('"')
    ? JSON.parse(out)
    : out;
};

// The vault.
if (
  spawnSync("op", ["vault", "get", VAULT], { stdio: "ignore" }).status !== 0
) {
  say(`creating the ${VAULT} vault`);
  op([
    "vault",
    "create",
    VAULT,
    "--description",
    "jaritanet: what Pulumi and its CI read",
  ]);
}

// The passphrase. Once the stack file holds its salt, the state is encrypted
// with it, so a missing one was lost rather than never made, and a new one
// would read nothing.
let item = readItem("pulumi");
if (
  item === undefined ||
  fieldValue(item, "env", "PULUMI_CONFIG_PASSPHRASE") === undefined
) {
  if (
    readFileSync("packages/infra/Pulumi.main.yaml", "utf8").includes(
      "encryptionsalt:",
    )
  ) {
    throw new Error(
      "the pulumi item has no PULUMI_CONFIG_PASSPHRASE, but Pulumi.main.yaml holds the salt of one the state is encrypted with: restore it from the item's history in 1Password, since a new one cannot read the state",
    );
  }
  say("generating the state passphrase");
  writeFields(
    "pulumi",
    {
      env: { PULUMI_CONFIG_PASSPHRASE: randomBytes(48).toString("base64url") },
    },
    NOTE,
  );
  item = readItem("pulumi");
}

// The bucket.
const BucketsSchema = z.union([
  z
    .object({ buckets: z.array(z.object({ name: z.string() })) })
    .transform((r) => r.buckets),
  z.array(z.object({ name: z.string() })),
]);
if (
  !BucketsSchema.parse(cf(["r2", "buckets", "list"])).some(
    (b) => b.name === bucket,
  )
) {
  say(`creating the ${bucket} bucket`);
  cf(["r2", "buckets", "create", "--name", bucket, "--location-hint", "weur"]);
}

// The token, and the S3 credentials derived from it.
const TokenSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
});
const tokens: z.infer<typeof TokenSchema>[] = [];
for (let page = 1; ; page++) {
  const batch = z
    .array(TokenSchema)
    .parse(
      cf([
        "accounts",
        "tokens",
        "list",
        "--per-page",
        "50",
        "--page",
        String(page),
      ]),
    );
  tokens.push(...batch);
  if (batch.length < 50) break;
}
const existing = tokens.find((t) => t.name === TOKEN);
if (existing !== undefined && existing.status !== "active") {
  throw new Error(
    `the ${TOKEN} token is ${existing.status}: delete it in the dashboard, then run this again`,
  );
}
const held =
  item !== undefined &&
  existing !== undefined &&
  fieldValue(item, "env", "AWS_ACCESS_KEY_ID") === existing.id &&
  fieldValue(item, "env", "AWS_SECRET_ACCESS_KEY") !== undefined;
if (!held) {
  let id: string;
  let value: string;
  if (existing === undefined) {
    say(`creating the ${TOKEN} token, for ${bucket}'s objects only`);
    const group = z
      .array(z.object({ id: z.string(), name: z.string() }))
      .parse(
        cf([
          "accounts",
          "tokens",
          "permission-groups",
          "list",
          "--name",
          PERMISSION,
        ]),
      )
      .find((g) => g.name === PERMISSION);
    if (group === undefined)
      throw new Error(`no "${PERMISSION}" permission group`);
    const policies = [
      {
        effect: "allow",
        permission_groups: [{ id: group.id }],
        resources: {
          [`com.cloudflare.edge.r2.bucket.${account}_default_${bucket}`]: "*",
        },
      },
    ];
    const created = z
      .object({ id: z.string(), value: z.string() })
      .parse(
        cf([
          "accounts",
          "tokens",
          "create",
          "--name",
          TOKEN,
          "--policies",
          JSON.stringify(policies),
        ]),
      );
    ({ id, value } = created);
  } else {
    say(`rolling the ${TOKEN} token, whose secret 1Password does not hold`);
    id = existing.id;
    value = z
      .union([
        z.string(),
        z.object({ value: z.string() }).transform((r) => r.value),
      ])
      .parse(cf(["accounts", "tokens", "roll", existing.id, "--force"]));
  }
  writeFields("pulumi", {
    env: {
      AWS_ACCESS_KEY_ID: id,
      AWS_SECRET_ACCESS_KEY: createHash("sha256").update(value).digest("hex"),
    },
  });
}

// The service account, and the Actions secret that holds its token.
const ci = readItem("github-actions");
let serviceToken = ci && fieldValue(ci, "env", "OP_SERVICE_ACCOUNT_TOKEN");
if (serviceToken === undefined) {
  say(
    `creating the ${SERVICE_ACCOUNT} service account, which can only read the ${VAULT} vault`,
  );
  serviceToken = op([
    "service-account",
    "create",
    SERVICE_ACCOUNT,
    "--vault",
    `${VAULT}:read_items`,
    "--raw",
  ]).trim();
  try {
    writeFields(
      "github-actions",
      { env: { OP_SERVICE_ACCOUNT_TOKEN: serviceToken } },
      "The token of the service account CI reads the vault with. `mise run pulumi:bootstrap` sets it as the repository's OP_SERVICE_ACCOUNT_TOKEN.",
    );
  } catch (error) {
    throw new Error(
      `the ${SERVICE_ACCOUNT} service account exists but its token could not be stored: delete it under Developer → Service Accounts in 1Password, then run this again`,
      { cause: error },
    );
  }
}
say("setting the repository's OP_SERVICE_ACCOUNT_TOKEN");
execFileSync(
  "gh",
  ["secret", "set", "OP_SERVICE_ACCOUNT_TOKEN", "--repo", REPOSITORY],
  {
    input: serviceToken,
    stdio: ["pipe", "ignore", "inherit"],
  },
);

// The backend, reached the way every run reaches it. A new token can take a
// few seconds to be accepted.
for (let attempt = 1; ; attempt++) {
  const result = spawnSync(
    resolve("mise-tasks/pulumi/_default"),
    ["stack", "ls", "--json"],
    {
      cwd: "packages/infra",
      encoding: "utf8",
    },
  );
  if (result.status === 0) {
    const stacks = z
      .array(z.object({ name: z.string() }))
      .parse(JSON.parse(result.stdout));
    say(
      `the backend answers; stacks: ${stacks.map((s) => s.name).join(", ") || "none yet"}`,
    );
    break;
  }
  if (attempt === 6) {
    throw new Error(
      `pulumi cannot reach the backend. If the bucket refuses the credentials, delete AWS_ACCESS_KEY_ID from the pulumi item and run this again, which rolls the token:\n${result.stderr.trim()}`,
    );
  }
  await setTimeout(5000);
}
