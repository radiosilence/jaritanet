#!/usr/bin/env -S node --experimental-strip-types --no-warnings
//MISE description="Move the stack's secrets into 1Password and its state into R2, once, after bootstrap"
//MISE depends=["setup"]
/**
 * Moves the stack off Pulumi Cloud. Run it once, after `mise run pulumi:bootstrap`,
 * signed in to 1Password as yourself and with the Pulumi CLI still logged in
 * to Pulumi Cloud, then commit `packages/infra/Pulumi.main.yaml`.
 *
 * 1. Deletes the PULUMI_ACCESS_TOKEN Actions secret, so CI stops deploying
 *    from the copy in Pulumi Cloud: a deploy there after the state is copied
 *    would leave the two disagreeing about what exists.
 * 2. Copies each secret in `Pulumi.main.yaml` into the `pulumi` item: the
 *    provider tokens into its `env` section, under the variables the providers
 *    read, and the program's into its `secrets` section. A field the item
 *    already holds is left alone.
 * 3. Copies the latest checkpoint into R2 with `pulumi stack migrate`, which
 *    re-encrypts its secrets under the passphrase and writes the passphrase's
 *    salt into `Pulumi.main.yaml`.
 * 4. Removes the secrets from `Pulumi.main.yaml`, leaving the salt.
 *
 * Each step checks whether it has happened already, so a run that stopped
 * partway can be repeated. The stack in Pulumi Cloud is left as it was; remove
 * it once deploys from R2 have succeeded, from `packages/infra`, with
 * `PULUMI_BACKEND_URL=https://api.pulumi.com pulumi stack rm
 * radiosilence/jaritanet/main --force --preserve-config`. `--force` removes the
 * state and leaves the resources alone; without `--preserve-config` it deletes
 * `Pulumi.main.yaml` too, which by then belongs to the stack in R2.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  fieldValue,
  readItem,
  writeFields,
  type Fields,
} from "../../scripts/onepassword.ts";

const REPOSITORY = "radiosilence/jaritanet";
const CLOUD = "https://api.pulumi.com";
const CLOUD_STACK = "radiosilence/jaritanet/main";
const STACK = "main";
const DIR = "packages/infra";
const CONFIG = join(DIR, "Pulumi.main.yaml");

/** Each provider key in the stack config, and the variable its provider reads. */
const PROVIDER_ENV: Record<string, string> = {
  "hcloud:token": "HCLOUD_TOKEN",
  "cloudflare:apiToken": "CLOUDFLARE_API_TOKEN",
};

const say = (line: string) => console.error(`→ ${line}`);

if (process.env.OP_SERVICE_ACCOUNT_TOKEN) {
  throw new Error(
    "OP_SERVICE_ACCOUNT_TOKEN is set: run this signed in to 1Password as yourself",
  );
}

/** The environment without PULUMI_BACKEND_URL, which would outrank Pulumi.yaml. */
const env = { ...process.env };
delete env.PULUMI_BACKEND_URL;

/** Runs Pulumi against R2, through the task every run goes through. */
const r2 = (args: string[], inherit = false) =>
  execFileSync(resolve("mise-tasks/pulumi/_default"), args, {
    cwd: DIR,
    env,
    encoding: "utf8",
    stdio: inherit ? "inherit" : ["ignore", "pipe", "inherit"],
  });

/** Runs Pulumi against Pulumi Cloud. */
const cloud = (args: string[]) =>
  execFileSync("pulumi", args, {
    cwd: DIR,
    env: { ...env, PULUMI_BACKEND_URL: CLOUD },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });

const item = readItem("pulumi");
if (
  item === undefined ||
  fieldValue(item, "env", "PULUMI_CONFIG_PASSPHRASE") === undefined ||
  fieldValue(item, "env", "AWS_SECRET_ACCESS_KEY") === undefined
) {
  throw new Error(
    "the pulumi item has no passphrase or bucket credentials yet: run `mise run pulumi:bootstrap` first",
  );
}

const stacks = () =>
  z
    .array(z.object({ name: z.string() }))
    .parse(JSON.parse(r2(["stack", "ls", "--json"])))
    .map((s) => s.name);
const migrated = stacks().includes(STACK);

// 1. Stop CI deploying from Pulumi Cloud.
const actionsSecrets = z
  .array(z.object({ name: z.string() }))
  .parse(
    JSON.parse(
      execFileSync(
        "gh",
        ["secret", "list", "--repo", REPOSITORY, "--json", "name"],
        { encoding: "utf8" },
      ),
    ),
  );
if (actionsSecrets.some((s) => s.name === "PULUMI_ACCESS_TOKEN")) {
  say("deleting PULUMI_ACCESS_TOKEN, so CI stops deploying from Pulumi Cloud");
  execFileSync(
    "gh",
    ["secret", "delete", "PULUMI_ACCESS_TOKEN", "--repo", REPOSITORY],
    { stdio: "inherit" },
  );
}

// A deploy that started before the secret went would still be writing to
// Pulumi Cloud, and a copy taken now would miss what it does next.
if (!migrated) {
  // Inside the project, its own stacks are listed by their short name; the
  // URL names the stack in full wherever this runs.
  const cloudStack = z
    .array(
      z.object({
        url: z.string().optional(),
        updateInProgress: z.boolean().optional(),
      }),
    )
    .parse(JSON.parse(cloud(["stack", "ls", "--all", "--json"])))
    .find((s) => s.url?.endsWith(`/${CLOUD_STACK}`));
  if (cloudStack === undefined) {
    throw new Error(`Pulumi Cloud has no ${CLOUD_STACK} to copy`);
  }
  if (cloudStack.updateInProgress) {
    throw new Error(
      `${CLOUD_STACK} is being updated: let that deploy finish, then run this again`,
    );
  }
}

// 2. The secrets, read through whichever backend encrypted them: Pulumi
// Cloud's key until the state moves, the passphrase after.
const ConfigSchema = z.record(
  z.string(),
  z.object({
    value: z.string().optional(),
    objectValue: z.unknown().optional(),
    secret: z.boolean(),
  }),
);
if (readFileSync(CONFIG, "utf8").includes("secure:")) {
  const args = ["config", "--show-secrets", "--json"];
  const config = ConfigSchema.parse(
    JSON.parse(
      migrated
        ? r2([...args, "-s", STACK])
        : cloud([...args, "-s", CLOUD_STACK]),
    ),
  );

  const found: Fields = { env: {}, secrets: {} };
  for (const [key, entry] of Object.entries(config)) {
    if (!entry.secret) continue;
    const variable = PROVIDER_ENV[key];
    if (variable !== undefined && entry.value !== undefined) {
      found.env[variable] = entry.value;
    } else if (key === "jaritanet:secrets") {
      Object.assign(
        found.secrets,
        z.record(z.string(), z.string()).parse(entry.objectValue),
      );
    } else {
      throw new Error(`${key} has no place in 1Password: map it here first`);
    }
  }

  // Traefik's DNS-01 token is the provider's token, which `src/secrets.ts`
  // reads from CLOUDFLARE_API_TOKEN, so 1Password holds it once.
  const { cloudflareApiToken, ...secrets } = found.secrets;
  if (
    cloudflareApiToken !== undefined &&
    cloudflareApiToken !== found.env.CLOUDFLARE_API_TOKEN
  ) {
    throw new Error(
      "secrets.cloudflareApiToken differs from cloudflare:apiToken, and src/secrets.ts reads one token for both",
    );
  }

  const missing: Fields = {};
  for (const [section, values] of Object.entries({ env: found.env, secrets })) {
    for (const [label, value] of Object.entries(values)) {
      if (fieldValue(item, section, label) === undefined) {
        missing[section] = { ...missing[section], [label]: value };
      } else {
        say(`keeping ${section}.${label}, which 1Password already holds`);
      }
    }
  }
  const count = Object.values(missing).reduce(
    (n, values) => n + Object.keys(values).length,
    0,
  );
  if (count > 0) {
    say(`copying ${count} secrets into 1Password`);
    writeFields("pulumi", missing);
  }
}

// 3. The state.
if (!migrated) {
  say(`copying ${CLOUD_STACK} into R2 as ${STACK}`);
  r2(
    [
      "stack",
      "migrate",
      CLOUD,
      CLOUD_STACK,
      "--target",
      STACK,
      "--secrets-provider",
      "passphrase",
      "--yes",
    ],
    true,
  );
}
r2(["stack", "select", STACK]);

// 4. The secrets out of the stack config, and the copy `stack migrate` kept of
// it, which holds them under Pulumi Cloud's key.
const keys = Object.entries(
  ConfigSchema.parse(JSON.parse(r2(["config", "--json", "-s", STACK]))),
)
  .filter(([, entry]) => entry.secret)
  .map(([key]) => key);
for (const key of keys) {
  say(`removing ${key} from Pulumi.main.yaml`);
  r2(["config", "rm", "-s", STACK, key]);
}
for (const file of readdirSync(DIR).filter((f) =>
  f.startsWith("Pulumi.main.yaml.bak."),
)) {
  rmSync(join(DIR, file));
}

say(
  "done: commit packages/infra/Pulumi.main.yaml, then check that `mise run preview -- --diff` changes nothing but the hcloud and cloudflare default providers, which no longer hold their tokens",
);
