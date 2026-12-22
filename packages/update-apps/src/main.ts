#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * Walks the tracked components, bumps whichever moved, and pushes a commit per
 * component.
 *
 * One pass rather than a job per component: the work is a few seconds of API
 * calls, and a matrix spent minutes booting runners to do it — then had to be
 * serialised anyway, because every entry writes the same file on the same
 * branch.
 *
 * The decisions live in versions.ts, which is where the tests are; this file is
 * the IO around them.
 */
// Every loop below is sequential on purpose. Entries commit to the same branch
// in turn, and the push retry has to see whether the previous attempt worked,
// so the usual "collect into Promise.all" advice would break both.
/* oxlint-disable no-await-in-loop */
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { parse } from "yaml";
import * as z from "zod";
import {
  applyTemplate,
  builtFrom,
  bumpPatch,
  chartServes,
  configDigest,
  decide,
  firstImage,
  holdsImage,
  normaliseVersion,
  parseImageRef,
  pickLatestTag,
  readTarget,
  settledTags,
  targetFile,
  type Tracked,
  TrackedListSchema,
  verifyRef,
  writeInstaller,
  writeTarget,
} from "./versions.ts";

/**
 * `--dry-run` reports what would move without touching the working tree, so the
 * release and registry checks can be exercised from a laptop. Any other argument
 * throws: a run without `--dry-run` pushes to main, so a mistyped flag must not
 * become one.
 */
const { "dry-run": dryRun } = parseArgs({
  options: { "dry-run": { type: "boolean", default: false } },
}).values;

const ROOT = join(import.meta.dirname, "..", "..", "..");
const TRACKED = join(ROOT, ".github", "tracked-versions.yml");

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(",");

const REGISTRIES: Record<
  string,
  {
    token: (repo: string) => string;
    manifest: (repo: string, tag: string) => string;
    blob?: (repo: string, digest: string) => string;
  }
> = {
  "ghcr.io": {
    token: (repo) =>
      `https://ghcr.io/token?scope=repository:${repo}:pull&service=ghcr.io`,
    manifest: (repo, tag) => `https://ghcr.io/v2/${repo}/manifests/${tag}`,
    blob: (repo, digest) => `https://ghcr.io/v2/${repo}/blobs/${digest}`,
  },
  "docker.io": {
    token: (repo) =>
      `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`,
    manifest: (repo, tag) =>
      `https://registry-1.docker.io/v2/${repo}/manifests/${tag}`,
  },
  // Prometheus publishes here, and its images can trail the GitHub release by a
  // day. A registry with no entry is not checked at all, so that lag would be
  // pinned as though the image existed.
  "quay.io": {
    token: (repo) =>
      `https://quay.io/v2/auth?service=quay.io&scope=repository:${repo}:pull`,
    manifest: (repo, tag) => `https://quay.io/v2/${repo}/manifests/${tag}`,
  },
};

const run = promisify(execFile);
/**
 * Commits are made as the bot, through the environment rather than `git
 * config`: that writes to the repository's shared config, and on a laptop every
 * worktree would commit as the bot from then on.
 */
const git = (...args: string[]) =>
  run("git", args, {
    cwd: ROOT,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "GitHub Action",
      GIT_AUTHOR_EMAIL: "action@github.com",
      GIT_COMMITTER_NAME: "GitHub Action",
      GIT_COMMITTER_EMAIL: "action@github.com",
    },
  });
const log = (message: string) => process.stdout.write(`${message}\n`);
const warn = (message: string) =>
  process.stdout.write(`::warning::${message}\n`);
const env = (name: string) => process.env[name] ?? "";

/**
 * A GitHub release does not prove an image was published. A release job that
 * runs alongside the image build rather than after it will happily tag a
 * release whose build then fails, and pinning to that is an ImagePullBackOff we
 * inflicted on ourselves. So ask the registry.
 */
async function imageExists(ref: string) {
  const { registry, repository, tag } = parseImageRef(ref);
  const endpoints = REGISTRIES[registry];
  if (!endpoints) {
    warn(`no registry client for ${registry}, skipping the existence check`);
    return true;
  }
  const auth = await fetch(endpoints.token(repository));
  if (!auth.ok) return false;
  const { token } = (await auth.json()) as { token?: string };
  if (!token) return false;
  const manifest = await fetch(endpoints.manifest(repository, tag), {
    headers: { authorization: `Bearer ${token}`, accept: MANIFEST_ACCEPT },
  });
  return manifest.status === 200 && holdsImage(await manifest.json());
}

/** The commit the image under a tag that moves was built from. */
async function taggedCommit(ref: string) {
  const { registry, repository, tag } = parseImageRef(ref);
  const endpoints = REGISTRIES[registry];
  if (!endpoints?.blob) return undefined;
  const auth = await fetch(endpoints.token(repository));
  if (!auth.ok) return undefined;
  const { token } = (await auth.json()) as { token?: string };
  const read = async (url: string): Promise<unknown> => {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: MANIFEST_ACCEPT },
    });
    return response.ok ? response.json() : undefined;
  };
  const tagged = await read(endpoints.manifest(repository, tag));
  const image = firstImage(tagged);
  const digest = configDigest(
    image ? await read(endpoints.manifest(repository, image)) : tagged,
  );
  return digest
    ? builtFrom(await read(endpoints.blob(repository, digest)))
    : undefined;
}

/** Whether the Helm repository's index lists the chart version. */
async function chartListed(indexUrl: string, chart: string, version: string) {
  const response = await fetch(indexUrl);
  if (!response.ok) return false;
  return chartServes(parse(await response.text()), chart, version);
}

/**
 * The short SHA a branch points at, for entries that follow one.
 *
 * Seven characters because that is what the container workflows tag with; the
 * pin has to be a tag that exists, not a commit that does.
 */
async function headSha(repo: string, branch: string) {
  try {
    const { stdout } = await run("gh", [
      "api",
      `repos/${repo}/commits/${branch}`,
      "--jq",
      ".sha",
    ]);
    return stdout.trim().slice(0, 7) || undefined;
  } catch {
    return undefined;
  }
}

const ReleaseSchema = z.object({ tag: z.string(), published: z.string() });

/**
 * `releases/latest` is repo-wide, which is right until a repo releases more than
 * one thing. With a prefix the list is read instead and filtered — skipping
 * drafts and prereleases, which is what `releases/latest` does for us otherwise.
 * A minimum age needs the list too, since the latest may be too new to take.
 */
async function latestTag(entry: Tracked, pinned: string | undefined) {
  const { repo, tagPrefix, minimumReleaseAge } = entry;
  try {
    if (!tagPrefix && !minimumReleaseAge) {
      const { stdout } = await run("gh", [
        "api",
        `repos/${repo}/releases/latest`,
        "--jq",
        ".tag_name",
      ]);
      return stdout.trim() || undefined;
    }
    const { stdout } = await run("gh", [
      "api",
      "--paginate",
      `repos/${repo}/releases`,
      "--jq",
      ".[] | select(.draft == false and .prerelease == false) | {tag: .tag_name, published: .published_at}",
    ]);
    const releases = stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => ReleaseSchema.parse(JSON.parse(line)));
    return pickLatestTag(
      settledTags(releases, entry, pinned, Date.now()),
      tagPrefix,
    );
  } catch {
    return undefined;
  }
}

/** The SHA-256 GitHub holds for each asset of a release, by the asset's name. */
async function assetDigests(repo: string, tag: string) {
  try {
    const { stdout } = await run("gh", [
      "api",
      `repos/${repo}/releases/tags/${tag}`,
      "--jq",
      '[.assets[] | {key: .name, value: (.digest // "" | ltrimstr("sha256:"))}] | from_entries',
    ]);
    return z.record(z.string(), z.string()).parse(JSON.parse(stdout));
  } catch {
    return {};
  }
}

/**
 * main can move while this runs — a merged PR, or a long list of releases to
 * fetch. Rebase these commits on top and retry, since it can move again between
 * the rebase and the push.
 */
async function pushWithRebase() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await git("pull", "--rebase", "--autostash");
      await git("push");
      return;
    } catch {
      if (attempt === 3) throw new Error("could not push after 3 attempts");
      log(`push attempt ${attempt} lost a race, retrying`);
      await sleep(attempt * 5000);
    }
  }
}

/**
 * One issue per run, and only when something moved — a job per component meant
 * a separate issue each, which buried the backlog in notifications nobody was
 * meant to action. Closed on creation for the same reason: it is a record that
 * something changed, not work.
 */
async function record(titles: string[], details: string[]) {
  const listed = `Updated ${titles.join(", ")}`;
  const title =
    listed.length > 200 ? `Updated ${titles.length} versions` : listed;
  const { stdout } = await run("gh", [
    "issue",
    "create",
    "--title",
    title,
    "--body",
    `${details.join("\n")}\n[Run](${env("RUN_URL")})`,
  ]);
  const url = stdout.trim();
  try {
    // The app installation can open an issue but is refused when amending one,
    // so closing uses the workflow's own token.
    await run(
      "gh",
      [
        "api",
        "-X",
        "PATCH",
        `repos/${env("GITHUB_REPOSITORY")}/issues/${url.slice(url.lastIndexOf("/") + 1)}`,
        "-f",
        "state=closed",
        "-f",
        "state_reason=completed",
      ],
      { env: { ...process.env, GH_TOKEN: env("ISSUE_TOKEN") } },
    );
  } catch {
    // Best-effort. The updates are already pushed by this point, and a note
    // left open is not worth reporting the run as failed over.
    warn(`opened ${url} but could not close it`);
  }
  log(`recorded at ${url}`);
}

const entries = TrackedListSchema.parse(parse(await readFile(TRACKED, "utf8")));
/**
 * The files entries rewrite, read once and kept in memory.
 *
 * Two entries can share a file — the metrics stack pins four upstreams in one —
 * and each bump commits separately, so a second entry has to see the first
 * one's edit rather than the copy on disk from before the run started.
 */
const sources = new Map<string, string>();
const current = async (entry: Tracked) => {
  const { text } = await source(targetFile(entry));
  return readTarget(entry, text);
};

const source = async (file: string) => {
  const abs = join(ROOT, file);
  const cached = sources.get(abs);
  if (cached !== undefined) return { abs, text: cached };
  const text = await readFile(abs, "utf8");
  sources.set(abs, text);
  return { abs, text };
};

if (!dryRun) {
  await git("pull", "--rebase", "--autostash");
}

const failed: string[] = [];
const titles: string[] = [];
const details: string[] = [];

for (const entry of entries) {
  if (entry.hold) {
    log(`${entry.app} — held: ${entry.hold}`);
    continue;
  }
  const pinned = await current(entry);
  const moving =
    entry.imageTag && entry.image
      ? applyTemplate(entry.image, entry.imageTag)
      : undefined;
  const tag = moving
    ? await taggedCommit(moving).catch(() => undefined)
    : entry.branch
      ? await headSha(entry.repo, entry.branch)
      : await latestTag(entry, pinned);
  if (!tag) {
    warn(
      moving
        ? `${entry.app} — could not read which commit ${moving} is`
        : `${entry.app} — no readable release on ${entry.repo}`,
    );
    failed.push(entry.app);
    continue;
  }

  // A commit is already the version; only a release tag needs unpicking.
  const version = moving || entry.branch ? tag : normaliseVersion(tag);
  const next = applyTemplate(entry.value, version);
  const chartRef =
    entry.helmIndex && entry.chart ? `${entry.chart} ${version}` : undefined;
  const ref = chartRef ?? verifyRef(entry, version);
  const decision = decide({
    tag,
    current: pinned,
    next,
    ref,
    exists: chartRef
      ? await chartListed(entry.helmIndex!, entry.chart!, version)
      : ref
        ? await imageExists(ref)
        : true,
  });

  if (decision.kind === "problem") {
    warn(`${entry.app} — ${decision.reason}`);
    failed.push(entry.app);
    continue;
  }
  if (decision.kind === "lagging") {
    warn(`${entry.app} — ${decision.reason}`);
    continue;
  }
  if (decision.kind === "up-to-date") {
    log(`${entry.app} — up to date (${decision.current})`);
    continue;
  }

  log(`${entry.app} — ${decision.from} -> ${decision.to}`);
  if (!dryRun) {
    const { abs, text } = await source(targetFile(entry));
    const rewritten = writeTarget(entry, text, decision.to);
    // `decide` already read the same key through the same matcher, so this
    // cannot miss — but it returns a value rather than throwing, and a silent
    // skip here would report a bump that was never written.
    if (rewritten === undefined) {
      warn(`${entry.app} — could not write into ${targetFile(entry)}`);
      failed.push(entry.app);
      continue;
    }
    if (entry.installer) {
      const { script, asset } = entry.installer;
      const installer = await source(script);
      const moved = writeInstaller(
        installer.text,
        asset,
        version,
        await assetDigests(entry.repo, tag),
      );
      if (moved === undefined) {
        warn(`${entry.app} — could not move ${script} to ${version}`);
        failed.push(entry.app);
        continue;
      }
      sources.set(installer.abs, moved);
      await writeFile(installer.abs, moved);
      await git("add", installer.abs);
    }
    if ("release" in entry) {
      const release = await source(entry.release);
      const bumped = bumpPatch(release.text);
      if (bumped === undefined) {
        warn(`${entry.app} — ${entry.release} is not a plain version`);
        failed.push(entry.app);
        continue;
      }
      sources.set(release.abs, `${bumped}\n`);
      await writeFile(release.abs, `${bumped}\n`);
      await git("add", release.abs);
    }
    sources.set(abs, rewritten);
    await writeFile(abs, rewritten);
    await git("add", abs);

    // A dependency bump is two files. `aube install --frozen-lockfile` is what
    // every workflow runs, and it refuses a manifest the lockfile disagrees
    // with — so a commit carrying only package.json is a red deploy rather than
    // a version that quietly did not take. Same commit, because the updater
    // commits per entry and each one has to stand on its own.
    if ("manifest" in entry) {
      await run("aube", ["install", "--fix-lockfile"], { cwd: ROOT });
      await git("add", join(ROOT, "aube-lock.yaml"));
    }
    // `-n`: the pre-commit hook lints, formats and typechecks a working tree a
    // human is about to push. This commit is one scalar written by the process
    // that just parsed it, on a runner whose only stake in the hook is that it
    // can fail — which it did, aborting a run that had already computed the
    // right bump.
    await git(
      "commit",
      "-qn",
      "-m",
      `chore: update ${entry.app} to ${decision.to}`,
    );
  }
  titles.push(`${entry.app} ${version}`);
  details.push(
    `- **${entry.app}** \`${decision.from}\` → \`${decision.to}\` (from ${entry.repo})`,
  );
}

if (titles.length === 0) {
  log("nothing to update");
} else if (dryRun) {
  log(`dry run — ${titles.length} update(s) not written`);
} else {
  await pushWithRebase();
  log(`pushed ${titles.length} update(s)`);
  await record(titles, details);
}

if (failed.length > 0) {
  // Only entries something here can act on reach this: a release that cannot be
  // read, a path the config moved out from under, a pin that no longer resolves.
  // An upstream whose image has not published yet warns and is not counted.
  process.stdout.write(`::error::needs attention: ${failed.join(" ")}\n`);
  process.exitCode = 1;
}
