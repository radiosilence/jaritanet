#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * Moves every npm dependency to the newest release the age gate admits,
 * refreshes the lockfile for advisories in transitive dependencies, and runs
 * `cargo update` in each Rust app. Review the diff, then commit.
 *
 * It bumps only what `aube outdated` reports, because `aube update --latest`
 * resolves past `minimumReleaseAge` and would undo the week's wait the
 * workspace config asks for. Two kinds of package are left alone:
 * `@radiosilence/*`, whose pins are deploys that `update-apps` makes, and a new
 * major of `@types/node`, which follows the node major in `mise.toml` rather
 * than the registry.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, existsSync } from "node:fs";
import { z } from "zod";

const OutdatedSchema = z.record(
  z.string(),
  z.object({ current: z.string(), latest: z.string() }),
);

const major = (version: string) => version.split(".")[0];

/**
 * `aube outdated -r --json` prints one object per workspace member, back to
 * back, and exits 1 when anything is outdated, so only a missing report fails.
 */
const outdated = spawnSync("aube", ["outdated", "-r", "--json"], {
  stdio: ["ignore", "pipe", "inherit"],
  encoding: "utf8",
});
if (outdated.status !== 0 && outdated.status !== 1)
  process.exit(outdated.status ?? 1);
const reports = outdated.stdout
  .split(/(?<=\})\n(?=\{)/)
  .filter((chunk) => chunk.trim())
  .map((chunk) => OutdatedSchema.parse(JSON.parse(chunk)));

const bumps = new Set<string>();
for (const report of reports) {
  for (const [name, { current, latest }] of Object.entries(report)) {
    if (name.startsWith("@radiosilence/")) continue;
    if (name === "@types/node" && major(current) !== major(latest)) continue;
    bumps.add(name);
  }
}

if (bumps.size) {
  console.log(`→ npm: ${[...bumps].join(", ")}`);
  execFileSync("aube", ["update", "-r", "--latest", "--exact", ...bumps], {
    stdio: "inherit",
  });
}

// Exits 1 while any advisory remains, which is often one whose fix is still
// inside the age gate; what remains is listed, and `deps:audit` lists it again.
console.log("→ npm: refreshing the lockfile for transitive advisories");
spawnSync("aube", ["audit", "--fix=update"], { stdio: "inherit" });

for (const app of readdirSync("apps")) {
  if (!existsSync(`apps/${app}/Cargo.toml`)) continue;
  console.log(`→ cargo: apps/${app}`);
  execFileSync("cargo", ["update"], { cwd: `apps/${app}`, stdio: "inherit" });
}
