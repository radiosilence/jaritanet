/**
 * The decisions behind bumping a tracked component, separated from the IO that
 * feeds them. Everything here is pure, because this is the part that breaks:
 * upstreams spell releases differently, registries lag behind release tags, and
 * the config underneath moves.
 */
import * as z from "zod";

/**
 * Where a tracked component's version is written down.
 *
 * Three kinds, because there are three kinds of thing to follow. An image this
 * deployment pulls is a pin in the package that deploys it. A component that
 * publishes its own deploy code is an ordinary dependency, and what moves is
 * the range in a `package.json` — the image it runs is then the published
 * package's business, not ours. A base image one of our own containers builds
 * on is its Dockerfile's `FROM`, and moving it is also a release of that
 * container.
 */
const TargetSchema = z.union([
  z.object({
    /** A `versions.ts`, relative to the repository root. */
    file: z.string().min(1),
    /**
     * The entry in that file's exported `VERSIONS` to rewrite. An identifier,
     * which is what makes the rewrite a plain regex: no escaping, and no way
     * for a key to carry pattern syntax of its own.
     */
    key: z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/),
  }),
  z.object({
    /** A `package.json`, relative to the repository root. */
    manifest: z.string().min(1),
    /** The dependency in it whose version to rewrite. */
    package: z.string().min(1),
  }),
  z.object({
    /**
     * A Dockerfile, relative to the repository root, whose `FROM` of the image
     * named in `value` to rewrite. For a base image this repository builds on,
     * which no `versions.ts` can hold because the build never reads one.
     */
    dockerfile: z.string().min(1),
    /**
     * The container's `VERSION` file, whose patch is bumped in the same commit.
     * An image releases only when its version changes, so a new base with no
     * bump would rebuild under a tag that already exists and never ship.
     */
    release: z.string().min(1),
  }),
]);

export const TrackedSchema = z
  .intersection(
    z.object({
      app: z.string(),
      repo: z.string(),
      value: z.string(),
      image: z.string().optional(),
      /** Why the pin stays where it is until this is removed. */
      hold: z.string().min(1).optional(),
      tagPrefix: z.string().optional(),
      /**
       * Minutes a release must have been out before it is taken, the unit and the
       * name aube uses for the npm packages. Not read for a `branch`.
       */
      minimumReleaseAge: z.number().int().positive().optional(),
      /**
       * A Helm repository's `index.yaml`, with `chart` the name in it. A chart's
       * GitHub release can precede its publication to the repository, and a pin
       * the repository does not serve fails every deploy, so the bump waits for
       * the index to list the version.
       */
      helmIndex: z.string().url().optional(),
      chart: z.string().optional(),
      /**
       * Follow a branch's head rather than a release.
       *
       * For something released continuously: blit is a website, and a typo fix
       * should not need a version bump to reach it. Its images are tagged by
       * commit, so what there is to follow is where the branch points.
       *
       * The resolved value is a short commit SHA and is used verbatim — it never
       * goes through `normaliseVersion`, which strips everything before the first
       * digit and would turn `e7ec682` into `7ec682`.
       */
      branch: z.string().optional(),
      /**
       * Follow a tag of `image` that moves, such as `main`, rather than a release.
       *
       * Only to find the commit it was built from, in its revision label. That
       * commit's SHA is what gets pinned, so each move changes the pod's image
       * and the node pulls it. Unlike `branch`, it names a commit whose checks
       * passed, where the repository retags only then.
       */
      imageTag: z.string().optional(),
      /**
       * A shell script that installs the same release on the hosts, moved in the
       * same commit so the two cannot part. It downloads `asset`, a template over
       * `{version}` and `{arch}`, and checks it against a digest it carries.
       */
      installer: z
        .object({ script: z.string().min(1), asset: z.string().min(1) })
        .optional(),
    }),
    TargetSchema,
  )
  .refine((entry) => !entry.imageTag || entry.image, {
    message: "an imageTag is a tag of `image`, which has to be given",
  });

const REVISION = "org.opencontainers.image.revision";

const IndexSchema = z.object({
  manifests: z.array(
    z.object({
      digest: z.string(),
      platform: z.object({ os: z.string() }).optional(),
    }),
  ),
});
const ManifestSchema = z.object({ config: z.object({ digest: z.string() }) });
const ConfigSchema = z.object({
  config: z.object({
    Labels: z.object({ [REVISION]: z.string().regex(/^[0-9a-f]{40}$/) }),
  }),
});

export const TrackedListSchema = z.array(TrackedSchema);

export type Tracked = z.infer<typeof TrackedSchema>;

export type Decision =
  | { kind: "up-to-date"; current: string }
  | { kind: "update"; from: string; to: string }
  // Upstream has moved and its image has not caught up. Reported, not failed —
  // see `decide`.
  | { kind: "lagging"; reason: string }
  | { kind: "problem"; reason: string };

/**
 * Upstreams disagree on how a release is spelled — `v3.2.1`, `traefik-34.5.0`.
 * Everything before the first digit goes, and each entry's template puts back
 * whatever form it actually needs.
 */
export const normaliseVersion = (tag: string) => tag.replace(/^\D*/, "");

/**
 * Numeric segment by segment, so `0.1.19` sorts above `0.1.9` — comparing the
 * whole string the ordinary way puts it below, because `1` < `9`. `+` splits
 * too, so k3s's `1.36.10+k3s1` compares its patch as the number 10.
 */
function compareVersions(a: string, b: string) {
  const partsA = normaliseVersion(a).split(/[.+-]/);
  const partsB = normaliseVersion(b).split(/[.+-]/);
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const partA = partsA[i] ?? "";
    const partB = partsB[i] ?? "";
    const numA = Number(partA);
    const numB = Number(partB);
    if (
      partA !== "" &&
      partB !== "" &&
      !Number.isNaN(numA) &&
      !Number.isNaN(numB)
    ) {
      if (numA !== numB) return numA - numB;
      continue;
    }
    if (partA !== partB) return partA < partB ? -1 : 1;
  }
  return 0;
}

/**
 * The newest release belonging to one component.
 *
 * The releases API is not reliably newest-first — this repo's own release
 * history for `mariastew` came back with `0.1.9` ahead of `0.1.19` — so this
 * has to sort rather than trust the order it is handed.
 *
 * A repo publishing several things cuts prefixed releases — this one releases
 * `serve-from-env-v1.2.0` and `files-v1.0.0` — and "the latest release" is then
 * repo-wide, so without a prefix an entry would take the version of whatever
 * released most recently and pin itself to an image that was never built.
 */
export const pickLatestTag = (tags: string[], prefix?: string) =>
  (prefix ? tags.filter((tag) => tag.startsWith(prefix)) : tags)
    .toSorted(compareVersions)
    .at(-1);

/**
 * The tags of the releases an entry with a `minimumReleaseAge` may take: those
 * that have been out long enough, and the one it is pinned to. Without the pin,
 * a version moved by hand before its time would be put back to an older one.
 */
export const settledTags = (
  releases: { tag: string; published: string }[],
  entry: Pick<Tracked, "minimumReleaseAge" | "value">,
  pinned: string | undefined,
  now: number,
) =>
  releases
    .filter(
      ({ tag, published }) =>
        now - Date.parse(published) >=
          (entry.minimumReleaseAge ?? 0) * 60_000 ||
        applyTemplate(entry.value, normaliseVersion(tag)) === pinned,
    )
    .map(({ tag }) => tag);

export const applyTemplate = (template: string, version: string) =>
  template.replaceAll("{version}", version);

/**
 * Splits a reference the way the registry APIs want it. Two or more slashes
 * means the first part is a host; otherwise it is Docker Hub, which files
 * official images under `library/` that a bare name omits.
 */
export function parseImageRef(ref: string) {
  const colon = ref.lastIndexOf(":");
  const tag = ref.slice(colon + 1);
  const name = ref.slice(0, colon);
  const parts = name.split("/");
  if (parts.length > 2) {
    const [registry, ...repository] = parts;
    return { registry, repository: repository.join("/"), tag };
  }
  return {
    registry: "docker.io",
    repository: parts.length === 2 ? name : `library/${name}`,
    tag,
  };
}

/**
 * The reference to confirm in a registry before committing a bump. Defaults to
 * the new value when that is already a full reference, so only entries writing
 * a bare tag need to spell `image` out; a Helm chart has none, and is skipped.
 */
/**
 * Whether a registry's manifest for a tag holds an image to run. A tag can be
 * published as an index listing no images, or only attestations, before its
 * images arrive (nginx:1.31.10-alpine did): it answers 200, yet nothing can
 * be pulled or built from it.
 */
export function holdsImage(manifest: unknown) {
  const listed = (manifest as { manifests?: { platform?: { os?: string } }[] })
    ?.manifests;
  if (!Array.isArray(listed)) return true;
  return listed.some((m) => m.platform?.os && m.platform.os !== "unknown");
}

/** The digest of the first image an index lists, or none for an image alone. */
export function firstImage(manifest: unknown) {
  return IndexSchema.safeParse(manifest).data?.manifests.find(
    (m) => m.platform && m.platform.os !== "unknown",
  )?.digest;
}

/** The digest of an image's configuration, which holds its labels. */
export const configDigest = (manifest: unknown) =>
  ManifestSchema.safeParse(manifest).data?.config.digest;

/** The full SHA of the commit an image says it was built from. */
export const builtFrom = (config: unknown) =>
  ConfigSchema.safeParse(config).data?.config.Labels[REVISION];

/** Whether a parsed Helm `index.yaml` lists this version of the chart. */
export function chartServes(index: unknown, chart: string, version: string) {
  const versions = (
    index as { entries?: Record<string, { version?: string }[]> }
  )?.entries?.[chart];
  return Array.isArray(versions) && versions.some((v) => v.version === version);
}

export function verifyRef(entry: Tracked, version: string) {
  if (entry.image) return applyTemplate(entry.image, version);
  const next = applyTemplate(entry.value, version);
  return /\/.*:/.test(next) ? next : undefined;
}

/**
 * The registry is checked even when the entry is already up to date, so a pin
 * that stopped resolving — a release deleted, or one whose image never
 * published in the first place — is reported rather than sitting quietly until
 * the next pod restart finds it.
 *
 * A missing image means two different things depending on which one is missing,
 * and only one of them is ours. A **pinned** ref that has gone is a live
 * deployment referencing something that no longer exists, and needs a human. A
 * **newer** release whose image has not published yet is an upstream mid-flight:
 * klutchell builds unbound's container separately from the release it tracks.
 * Nothing here is wrong, nothing here can act, and the entry simply stays where
 * it is.
 *
 * That distinction is the difference between an alarm and noise. Treating both
 * as failures left this workflow red for a week over two upstreams behaving
 * exactly as they always have, which is the state where nobody reads it any
 * more and the pin that genuinely broke goes out with the tide.
 */
export function decide({
  tag,
  current,
  next,
  ref,
  exists,
}: {
  tag: string;
  current: string | undefined;
  next: string;
  ref: string | undefined;
  exists: boolean;
}): Decision {
  // An empty read means the path matches nothing — a renamed id, or a
  // restructured config. Say so, rather than silently stop tracking it.
  if (!current) {
    return {
      kind: "problem",
      reason: "nothing at the configured path, the config moved",
    };
  }
  if (ref && !exists) {
    return current === next
      ? {
          kind: "problem",
          reason: `pinned to ${ref}, which is not in the registry`,
        }
      : {
          kind: "lagging",
          reason: `released ${tag} but ${ref} is not in the registry yet; staying on ${current}`,
        };
  }
  if (current === next) return { kind: "up-to-date", current };
  return { kind: "update", from: current, to: next };
}

/**
 * One pin inside a package's `versions.ts`, written as `key: "value"`.
 *
 * A regex rather than a TypeScript parse, and what makes that safe is what it
 * insists on: the key must appear exactly once in the file as a quoted string
 * literal. Absent, duplicated, or computed is a miss rather than a guess, and
 * `decide` turns a miss into a reported problem. These files hold pins and
 * nothing else, so there is no second `hysteria:` for it to find.
 */
const pinPattern = (key: string) => `^(\\s*${key}: ")([^"]*)(")`;

export function readConst(source: string, key: string) {
  const all = source.match(new RegExp(pinPattern(key), "gm"));
  if (all?.length !== 1) return undefined;
  return new RegExp(pinPattern(key), "m").exec(source)?.[2];
}

/**
 * Replaces the literal and nothing else, so a bump is one changed line and the
 * docblocks around it are untouched.
 */
export function writeConst(source: string, key: string, value: string) {
  if (readConst(source, key) === undefined) return undefined;
  return source.replace(
    new RegExp(pinPattern(key), "m"),
    (_, before: string, __: string, after: string) =>
      `${before}${value}${after}`,
  );
}

/**
 * One dependency's version in a `package.json`.
 *
 * A regex over the text rather than a parse-and-reserialise, for the reason the
 * pin writer is one: a bump should change one line and leave the rest of the
 * file exactly as it was. The package name is matched literally, so a scope's
 * `@` and `/` cannot be read as pattern syntax.
 */
const dependencyPattern = (pkg: string) =>
  `^(\\s*"${pkg.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}":\\s*")([^"]*)(")`;

export function readDependency(manifest: string, pkg: string) {
  const all = manifest.match(new RegExp(dependencyPattern(pkg), "gm"));
  if (all?.length !== 1) return undefined;
  return new RegExp(dependencyPattern(pkg), "m").exec(manifest)?.[2];
}

export function writeDependency(manifest: string, pkg: string, value: string) {
  if (readDependency(manifest, pkg) === undefined) return undefined;
  return manifest.replace(
    new RegExp(dependencyPattern(pkg), "m"),
    (_, before: string, __: string, after: string) =>
      `${before}${value}${after}`,
  );
}

/**
 * The one `FROM` of an image in a Dockerfile, as the full reference. Matched by
 * the image's name, so a stage built from another image is not a candidate, and
 * the same image named twice is a miss rather than a guess.
 */
export function readBase(dockerfile: string, name: string) {
  const lines = baseLines(dockerfile, name);
  return lines.length === 1 ? lines[0]!.ref : undefined;
}

/** Rewrites the reference on the line `readBase` found, and nothing else. */
export function writeBase(dockerfile: string, name: string, ref: string) {
  const found = baseLines(dockerfile, name);
  if (found.length !== 1) return undefined;
  const { index, line, ref: current } = found[0]!;
  const lines = dockerfile.split("\n");
  lines[index] = line.replace(current, () => ref);
  return lines.join("\n");
}

const baseLines = (dockerfile: string, name: string) =>
  dockerfile
    .split("\n")
    .flatMap((line, index) =>
      line.startsWith(`FROM ${name}:`)
        ? [{ index, line, ref: line.split(/\s+/)[1]! }]
        : [],
    );

/** `1.0.2` to `1.0.3`, or undefined for anything that is not plain semver. */
export function bumpPatch(version: string) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  return match ? `${match[1]}.${match[2]}.${Number(match[3]) + 1}` : undefined;
}

/**
 * Moves an install script to a version: its `version=` line, and the `digest=`
 * beside each `arch=`. `digests` is keyed by asset name. Undefined when the
 * script has no such lines or the release lacks an asset one of them needs.
 */
export function writeInstaller(
  script: string,
  asset: string,
  version: string,
  digests: Record<string, string>,
) {
  const versions = script.match(/^version=.*$/gm);
  const arches = [...script.matchAll(/arch=(\w+); digest=([0-9a-f]{64})/g)];
  if (versions?.length !== 1 || arches.length === 0) return undefined;
  let moved = script.replace(/^version=.*$/m, `version=${version}`);
  for (const [line, arch = "", old = ""] of arches) {
    const name = applyTemplate(asset, version).replaceAll("{arch}", arch);
    const digest = digests[name];
    if (!digest) return undefined;
    moved = moved.replace(line, line.replace(old, digest));
  }
  return moved;
}

/** The image name in a template such as `nginx:{version}-alpine`. */
const imageName = (template: string) =>
  template.slice(0, template.lastIndexOf(":"));

/** Which file an entry rewrites, whichever kind of target it is. */
export const targetFile = (entry: Tracked) =>
  "file" in entry
    ? entry.file
    : "manifest" in entry
      ? entry.manifest
      : entry.dockerfile;

export function readTarget(entry: Tracked, source: string) {
  if ("file" in entry) return readConst(source, entry.key);
  if ("manifest" in entry) return readDependency(source, entry.package);
  return readBase(source, imageName(entry.value));
}

export function writeTarget(entry: Tracked, source: string, value: string) {
  if ("file" in entry) return writeConst(source, entry.key, value);
  if ("manifest" in entry) return writeDependency(source, entry.package, value);
  return writeBase(source, imageName(entry.value), value);
}
