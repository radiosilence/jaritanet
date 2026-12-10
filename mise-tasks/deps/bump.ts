#!/usr/bin/env -S node --experimental-strip-types --no-warnings
//MISE description="Bump npm and Cargo dependencies to the newest releases the age gate admits"
//MISE depends=["setup"]
/**
 * Moves every npm dependency to the newest release the age gate admits,
 * refreshes the lockfile for advisories in transitive dependencies, and runs
 * `cargo update` in each Rust app. Review the diff, then commit.
 *
 * It names the packages `aube outdated` reports rather than running an
 * unscoped `aube update --latest`, which has been seen writing releases still
 * inside `minimumReleaseAge`. `@radiosilence/*` is left alone, because those
 * pins are deploys that `update-apps` makes, and `@types/node` stays on the
 * node major it is on, which follows `mise.toml` rather than the registry.
 *
 * Cargo has no release-age gate, so `cargo update` takes whatever crates.io
 * holds: read the lockfile diff before committing it.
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
if (outdated.error) throw outdated.error;
if (outdated.status !== 0 && outdated.status !== 1)
  process.exit(outdated.status ?? 1);
const reports = outdated.stdout
  .split(/(?<=\})\n(?=\{)/)
  .filter((chunk) => chunk.trim())
  .map((chunk) => OutdatedSchema.parse(JSON.parse(chunk)));

const bumps = new Set<string>();
let nodeTypesMajor: string | undefined;
for (const report of reports) {
  for (const [name, { current, latest }] of Object.entries(report)) {
    if (name.startsWith("@radiosilence/")) continue;
    if (name === "@types/node" && major(current) !== major(latest)) {
      nodeTypesMajor = major(current);
      continue;
    }
    bumps.add(name);
  }
}

if (bumps.size) {
  console.log(`→ npm: ${[...bumps].join(", ")}`);
  execFileSync("aube", ["update", "-r", "--latest", "--exact", ...bumps], {
    stdio: "inherit",
  });
}

// `aube update` takes no range, and `aube add` does: the newest release within
// the current major. Only the workspace root depends on it.
if (nodeTypesMajor) {
  console.log(`→ npm: @types/node@${nodeTypesMajor}`);
  execFileSync(
    "aube",
    ["add", "-D", "-E", "-w", `@types/node@${nodeTypesMajor}`],
    { stdio: "inherit" },
  );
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
