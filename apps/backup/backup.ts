/**
 * Copies a service's state while its server runs, checks the copy, encrypts it to
 * a public key and uploads it. `tools/netbird/state.ts` checks a restored copy
 * with the same `validateSnapshot`.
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
import { pathToFileURL } from "node:url";

export const options = { maxBuffer: 256 * 1024 * 1024 };

/**
 * Copies a database through SQLite's online backup in a single step, so it is
 * consistent while something else writes to it.
 */
async function copyDatabase(from: string | URL, to: string) {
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
 * Copies a database that keeps a write-ahead log, with `copy`. A server that
 * stopped cleanly leaves no log, and SQLite cannot open the database from a
 * read-only mount without one unless told that nothing will change it. The server
 * can start or stop during either, so a copy counts only if that held, and an
 * error is tried again: for a moment at each end the log is there without the
 * index SQLite needs to read it.
 */
async function copyLive(
  from: string,
  to: string,
  copy: (from: URL, to: string) => void | Promise<void> = copyDatabase,
) {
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
      const live = running();
      const before = version();
      const uri = pathToFileURL(from);
      uri.search = live ? "mode=ro" : "immutable=1";
      await copy(uri, to);
      if (live || (!running() && version() === before)) return;
      failure = new Error("the server kept starting and stopping");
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
  await copyLive(join(from, "koan.db"), join(to, "koan.db"));
  cpSync(join(from, "auth"), join(to, "auth"), { recursive: true });
  for (const file of ["config.toml", "config.local.toml"])
    if (existsSync(join(from, file)))
      copyFileSync(join(from, file), join(to, file));
}

/**
 * séanced's raw logs of what peers searched for and opened. They are nearly all of
 * its database's gigabytes, it deletes them itself as they age, and the daily
 * totals made from them are in other tables.
 */
const SEANCED_LOGS = new Set(["share_events", "search_terms"]);

/**
 * Copies séanced's database without the rows of its logs, in one transaction, so
 * the tables agree with each other. Indexes and triggers come after the rows:
 * a trigger would count them again. `user_version` is how séanced knows which
 * migrations the database has had.
 */
function copyWithoutLogs(from: URL, to: string) {
  const db = new DatabaseSync(to, { enableForeignKeyConstraints: false });
  try {
    db.prepare("ATTACH ? AS live").run(from.href);
    db.exec("BEGIN");
    const objects = db
      .prepare(
        `SELECT type, name, sql FROM live.sqlite_schema
         WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type <> 'table'`,
      )
      .all();
    for (const { type, name, sql } of objects) {
      db.exec(String(sql));
      if (type === "table" && !SEANCED_LOGS.has(String(name)))
        db.exec(`INSERT INTO main."${name}" SELECT * FROM live."${name}"`);
    }
    db.exec(`DELETE FROM main.sqlite_sequence;
      INSERT INTO main.sqlite_sequence SELECT * FROM live.sqlite_sequence`);
    const version = db.prepare("PRAGMA live.user_version").get();
    db.exec(`PRAGMA main.user_version = ${Number(version?.user_version)}`);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

/** Copies the database alone: séanced makes its library index and caches again. */
export const copySeanced = (from: string, to: string) =>
  copyLive(join(from, "slsk.db"), join(to, "slsk.db"), copyWithoutLogs);

/** Copies the database alone: the images are in the bucket, and the rest is cache. */
export const copyDither = (from: string, to: string) =>
  copyLive(join(from, "dither.db"), join(to, "dither.db"));

/**
 * The gateway's databases, each with a table that only people signing in fill.
 * Hydra's clients would not do, since `apps/auth` registers its own at each start.
 */
const POSTGRES = {
  mcp_gateway: "credentials",
  hydra: "hydra_oauth2_refresh",
};

/**
 * Dumps the gateway's databases as SQL. Unlike pg_dump's own format, an older
 * server's psql can read it, and the image's pg_dump is newer than the server.
 */
export function dumpPostgres(to: string) {
  for (const database of Object.keys(POSTGRES))
    execFileSync("pg_dump", [
      "--clean",
      "--if-exists",
      `--file=${join(to, `${database}.sql`)}`,
      database,
    ]);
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

/** Throws unless the archive holds an intact database with a user. */
export const validateDither = (input: Buffer) =>
  inspect(input, (dir) => {
    if (!checkDatabase(join(dir, "dither.db"), "SELECT 1 FROM users"))
      throw new Error("dither's database has no users");
  });

/**
 * Throws unless the archive holds an intact database with a download in it. The
 * account says nothing: séanced saves it in a new database when it signs in.
 */
export const validateSeanced = (input: Buffer) =>
  inspect(input, (dir) => {
    if (!checkDatabase(join(dir, "slsk.db"), "SELECT 1 FROM jobs"))
      throw new Error("séanced's database has no downloads");
  });

/** Throws unless each dump is complete and its table in `POSTGRES` has a row. */
export const validatePostgres = (input: Buffer) =>
  inspect(input, (dir) => {
    for (const [database, table] of Object.entries(POSTGRES)) {
      const dump = readFileSync(join(dir, `${database}.sql`), "utf8");
      if (!dump.includes("\n-- PostgreSQL database dump complete\n"))
        throw new Error(`The dump of ${database} is cut short`);
      if (
        !new RegExp(`^COPY public\\.${table} .*;\\n(?!\\\\\\.)`, "m").test(dump)
      )
        throw new Error(`The dump of ${database} has no ${table}`);
    }
  });

export const encrypt = (input: Buffer, recipient: string, file: string) =>
  execFileSync("age", ["-r", recipient, "-o", file], { input });

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const services = new Map<
  string,
  {
    copy: (dir: string) => void | Promise<void>;
    validate: (snapshot: Buffer) => unknown;
  }
>([
  [
    "netbird",
    {
      copy: async (dir) => {
        await copyState("/state", dir);
        writeFileSync(join(dir, "store-id"), env("STORE_ID"));
      },
      validate: validateSnapshot,
    },
  ],
  ["koan", { copy: (dir) => copyKoan("/state", dir), validate: validateKoan }],
  [
    "dither",
    { copy: (dir) => copyDither("/state", dir), validate: validateDither },
  ],
  [
    "seanced",
    { copy: (dir) => copySeanced("/state", dir), validate: validateSeanced },
  ],
  ["mcp-gateway", { copy: dumpPostgres, validate: validatePostgres }],
]);

async function run() {
  const name = env("SERVICE");
  const service = services.get(name);
  if (!service) throw new Error(`Unknown service ${name}`);
  const work = mkdtempSync(join(tmpdir(), "backup-"));
  const state = mkdtempSync(join(work, "state-"));
  await service.copy(state);
  const snapshot = pack(state);
  service.validate(snapshot);
  const file = join(work, "snapshot.age");
  encrypt(snapshot, env("BACKUP_RECIPIENT"), file);
  const object = `${name}/${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}.tar.gz.age`;
  // As configuration on stdin, since other processes can read arguments. The
  // last attempt ends within the Job's deadline, so a failure is still reported.
  execFileSync("curl", ["-fsS", "--config", "-"], {
    input: `url = "${env("BACKUP_URL")}/${object}"
upload-file = "${file}"
user = "${env("AWS_ACCESS_KEY_ID")}:${env("AWS_SECRET_ACCESS_KEY")}"
aws-sigv4 = "aws:amz:auto:s3"
header = "If-None-Match: *"
retry = 3
retry-max-time = 480
max-time = 240
`,
  });
  console.log(`Uploaded ${object}, ${statSync(file).size} bytes`);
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
