/**
 * Copies NetBird's or koan's state while its server runs, checks the copy,
 * encrypts it to a public key and uploads it. `tools/netbird/state.ts` checks a
 * restored copy with the same `validateSnapshot`.
 *
 * Imports nothing outside Node, since the image holds only this file.
 */
import { execFileSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { setTimeout } from "node:timers/promises";

export const options = { maxBuffer: 256 * 1024 * 1024 };

/**
 * Copies a database through SQLite's online backup in a single step, so it is
 * consistent while something else writes to it.
 */
async function copyDatabase(from: string, to: string) {
  const db = new DatabaseSync(from, { readOnly: true, timeout: 10_000 });
  try {
    await backup(db, to, { rate: 2 ** 30 });
  } finally {
    db.close();
  }
}

/**
 * Copies NetBird's directory, which is flat. Two of its databases can be moments
 * apart. A subdirectory is an error rather than an omission.
 */
export async function copyState(from: string, to: string) {
  for (const file of readdirSync(from)) {
    if (/-(journal|wal|shm)$/.test(file)) continue;
    if (!file.endsWith(".db")) {
      copyFileSync(join(from, file), join(to, file));
      continue;
    }
    await copyDatabase(join(from, file), join(to, file));
  }
}

/**
 * Copies koan's database. While koan runs, that is SQLite's online backup.
 * Stopped cleanly, koan leaves no log, SQLite cannot open the database from a
 * read-only mount without one, and the file is the whole of it. koan can start or
 * stop during either, so a copy counts only if nothing changed under it, and an
 * error is tried again: for a moment at each end the log is there without the
 * index SQLite needs to read it.
 */
async function copyKoanDatabase(from: string, to: string) {
  const running = () => existsSync(`${from}-wal`);
  const version = () => {
    const { ino, mtimeNs, size } = statSync(from, { bigint: true });
    return `${ino} ${mtimeNs} ${size}`;
  };
  let failure: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await setTimeout(1000);
    for (const suffix of ["", "-wal", "-shm", "-journal"])
      rmSync(to + suffix, { force: true });
    try {
      if (running()) return await copyDatabase(from, to);
      const before = version();
      copyFileSync(from, to);
      if (!running() && version() === before) return;
      failure = new Error("koan kept starting and stopping during the copy");
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/**
 * Copies the part of koan's directory that it cannot make again: its database,
 * its keys and its settings, whose files exist only once something has been set.
 * The covers beside them are fetched again, and are most of its size.
 */
export async function copyKoan(from: string, to: string) {
  await copyKoanDatabase(join(from, "koan.db"), join(to, "koan.db"));
  cpSync(join(from, "auth"), join(to, "auth"), { recursive: true });
  for (const file of ["config.toml", "config.local.toml"])
    if (existsSync(join(from, file)))
      copyFileSync(join(from, file), join(to, file));
}

export const pack = (dir: string) =>
  execFileSync("tar", ["-czf", "-", "-C", dir, "."], options);

/** Throws unless the database is intact and `query` finds something in it. */
function checkDatabase(path: string, query?: string) {
  const file = basename(path);
  if (!statSync(path).size) throw new Error(`${file} is empty`);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
      throw new Error(`${file} is damaged`);
    return !query || db.prepare(query).get() !== undefined;
  } finally {
    db.close();
  }
}

/** Runs `check` on the extracted archive, unless it is unsafe to extract. */
function inspect<T>(input: Buffer, check: (dir: string) => T) {
  const tar = (...args: string[]) =>
    execFileSync("tar", args, { input, ...options, encoding: "utf8" });
  const names = tar("-tzf", "-").trimEnd().split("\n");
  const entries = tar("-tvzf", "-").trimEnd().split("\n");
  if (
    entries.length !== names.length ||
    entries.some((line) => !/^[-d]/.test(line)) ||
    names.some((name) => name.startsWith("/") || name.split("/").includes(".."))
  ) {
    throw new Error("Unsafe archive entry");
  }
  const dir = mkdtempSync(join(tmpdir(), "check-"));
  try {
    tar("-xzf", "-", "-C", dir);
    return check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Throws unless the archive holds intact databases and at least one account and
 * peer: a server that lost its state starts an empty one, which is intact.
 * Returns the fingerprint of the key its store is encrypted with.
 */
export const validateSnapshot = (input: Buffer) =>
  inspect(input, (dir) => {
    checkDatabase(join(dir, "idp.db"));
    if (!checkDatabase(join(dir, "store.db"), "SELECT 1 FROM accounts, peers"))
      throw new Error("NetBird's store has no account or no peers");
    const id = readFileSync(join(dir, "store-id"), "utf8").trim();
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid store key id");
    return id;
  });

/** Throws unless the archive holds an intact database with a user, and koan's key. */
export const validateKoan = (input: Buffer) =>
  inspect(input, (dir) => {
    if (!checkDatabase(join(dir, "koan.db"), "SELECT 1 FROM users"))
      throw new Error("koan's database has no users");
    // Without it koan makes a new one, which can open nothing sealed before.
    createPrivateKey(readFileSync(join(dir, "auth", "ed25519.pem")));
  });

export const encrypt = (input: Buffer, recipient: string, file: string) =>
  execFileSync("age", ["-r", recipient, "-o", file], { input });

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const services = {
  netbird: async (dir: string) => {
    await copyState("/state", dir);
    writeFileSync(join(dir, "store-id"), env("STORE_ID"));
    const snapshot = pack(dir);
    validateSnapshot(snapshot);
    return snapshot;
  },
  koan: async (dir: string) => {
    await copyKoan("/state", dir);
    const snapshot = pack(dir);
    validateKoan(snapshot);
    return snapshot;
  },
};

async function run() {
  const service = env("SERVICE");
  if (service !== "netbird" && service !== "koan")
    throw new Error(`Unknown service ${service}`);
  const work = mkdtempSync(join(tmpdir(), "backup-"));
  const state = mkdtempSync(join(work, "state-"));
  const snapshot = await services[service](state);
  const file = join(work, "snapshot.age");
  encrypt(snapshot, env("BACKUP_RECIPIENT"), file);
  const name = `${service}/${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}.tar.gz.age`;
  // As configuration on stdin, since other processes can read arguments. The
  // last attempt ends within the Job's deadline, so a failure is still reported.
  execFileSync("curl", ["-fsS", "--config", "-"], {
    input: `url = "${env("BACKUP_URL")}/${name}"
upload-file = "${file}"
user = "${env("AWS_ACCESS_KEY_ID")}:${env("AWS_SECRET_ACCESS_KEY")}"
aws-sigv4 = "aws:amz:auto:s3"
header = "If-None-Match: *"
retry = 3
retry-max-time = 480
max-time = 240
`,
  });
  console.log(`Uploaded ${name}, ${statSync(file).size} bytes`);
}

/** Success is silent: `backup-freshness.yml` notices when uploads stop. */
async function report(error: unknown) {
  console.error(String(error));
  process.exitCode = 1;
  const { ok, status } = await fetch(
    `https://api.telegram.org/bot${env("TELEGRAM_BOT_TOKEN")}/sendMessage`,
    {
      method: "POST",
      body: new URLSearchParams({
        chat_id: env("TELEGRAM_CHAT_ID"),
        text: `${process.env.SERVICE} backup failed: ${error}`.slice(0, 4000),
      }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!ok) throw new Error(`Telegram answered ${status}`);
}

if (import.meta.main) await run().catch(report);
