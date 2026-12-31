/**
 * Copies a service's state while its server runs, checks the copy, encrypts it to
 * a public key and uploads it. `tools/netbird/state.ts` checks a restored copy
 * with the same `validateSnapshot`.
 *
 * Imports nothing outside Node, since the image holds only this file.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, hkdfSync } from "node:crypto";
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
 * The tables of séanced's that hold what someone wrote or chose. The rest is
 * history, statistics, or made again from the library and the network, and runs to
 * gigabytes. A new table that people fill has to be added here.
 */
const SEANCED_TABLES = [
  "ban_patterns",
  "bans",
  "buddies",
  "interests",
  "messages",
  "profiles",
  "rooms",
  "wishes",
];

/**
 * Copies those tables into an otherwise empty database that séanced can start on:
 * `user_version` is how it knows which migrations a database has had. A wish
 * loses what its searches found, and one whose album was imported or turned down
 * is left out, since without its job séanced would download the album again.
 */
function copyChoices(from: URL, to: string) {
  const db = new DatabaseSync(to, { enableForeignKeyConstraints: false });
  try {
    db.prepare("ATTACH ? AS live").run(from.href);
    db.exec("BEGIN");
    const objects = db
      .prepare(
        `SELECT sql FROM live.sqlite_schema
         WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type <> 'table'`,
      )
      .all();
    for (const { sql } of objects) db.exec(String(sql));
    for (const table of SEANCED_TABLES)
      db.exec(`INSERT INTO main.${table} SELECT * FROM live.${table}`);
    db.exec(`DELETE FROM main.wishes
        WHERE job_id IN (SELECT id FROM live.jobs
          WHERE status IN ('imported', 'cancelled'));
      UPDATE main.wishes SET job_id = NULL, searched_at = NULL, found = NULL`);
    const version = db.prepare("PRAGMA live.user_version").get();
    db.exec(`PRAGMA main.user_version = ${Number(version?.user_version)}`);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

export const copySeanced = (from: string, to: string) =>
  copyLive(join(from, "slsk.db"), join(to, "slsk.db"), copyChoices);

/** Copies the database alone: the images are in the bucket, and the rest is cache. */
export const copyDither = (from: string, to: string) =>
  copyLive(join(from, "dither.db"), join(to, "dither.db"));

/**
 * Dumps the MCP gateway's database, which holds the saved logins, as SQL. Unlike
 * pg_dump's own format, an older server's psql can read it, and the image's
 * pg_dump is newer than the server. Sessions, and Hydra's database beside this
 * one, are made again as people sign in.
 */
export function dumpGateway(to: string) {
  execFileSync("pg_dump", [
    "--clean",
    "--if-exists",
    "--exclude-table-data=sessions",
    "--exclude-table-data=oauth_flows",
    `--file=${join(to, "mcp_gateway.sql")}`,
    "mcp_gateway",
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

/**
 * Whether `pem` is an Ed25519 private key that koan would take. The PEM koan made
 * holds the public key after the private one, and koan refuses a pair that does not
 * match, which Node reads without complaint.
 */
function isEd25519(pem: Buffer) {
  try {
    const { crv, x } = createPrivateKey(pem).export({ format: "jwk" });
    const body = pem.toString("latin1").split("-----")[2] ?? "";
    const der = Buffer.from(body, "base64");
    // The fifth byte is the version, which is 0 for a private key alone.
    const paired =
      der[4] === 0 || der.toString("base64url", der.length - 32) === x;
    return crv === "Ed25519" && paired;
  } catch {
    return false;
  }
}

/**
 * koan's `server.key`, which koan takes only as it writes it: two secrets that are
 * not all zeros, and the SHA-256 of their lines.
 */
const SERVER_KEY =
  /^(tokens (?!0{64})[\da-f]{64}\nsealing (?!0{64})((?:[\da-f]{2}){32,})\n)sha256 ([\da-f]{64})\n$/;

/**
 * The secret in a `server.key` that seals what koan's database holds, or nothing if
 * koan would refuse the file. It is 32 bytes, or the PEM of a server that had one.
 */
function sealingSecret(file: Buffer) {
  const [, secrets = "", hex = "", digest] =
    SERVER_KEY.exec(file.toString("latin1")) ?? [];
  if (createHash("sha256").update(secrets).digest("hex") !== digest) return;
  const secret = Buffer.from(hex, "hex");
  if (secret.length === 32 || isEd25519(secret)) return secret;
}

/** What koan's database holds to know its sealing secret by, once koan has put it there. */
function koanVerifier(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const table =
      "SELECT 1 FROM sqlite_schema WHERE name = 'koan_auth_sealing'";
    if (!db.prepare(table).get()) return;
    return db.prepare("SELECT verifier FROM koan_auth_sealing").get()?.verifier;
  } finally {
    db.close();
  }
}

/**
 * Throws unless the archive holds an intact database with a user, and the key that
 * opens what the database holds sealed.
 *
 * That key is in `server.key` if there is one. A server from before that file has
 * `ed25519.pem` alone. An upgraded one keeps the PEM, and makes a lost `server.key`
 * from it again, but only if its database was sealed under that PEM. A database with
 * no verifier is from before `server.key`, or was copied while koan was getting new
 * keys, when nothing in it is sealed.
 */
export const validateKoan = (input: Buffer) =>
  inspect(input, (dir) => {
    const path = join(dir, "koan.db");
    if (!checkDatabase(path, "SELECT 1 FROM users"))
      throw new Error("koan's database has no users");
    const verifier = koanVerifier(path);
    const opens = (secret: Buffer) =>
      verifier === undefined ||
      verifier ===
        Buffer.from(
          hkdfSync("sha256", secret, "koan", "sealing key check v1", 32),
        ).toString("hex");
    const key = join(dir, "auth", "server.key");
    const pem = join(dir, "auth", "ed25519.pem");
    if (existsSync(key)) {
      const secret = sealingSecret(readFileSync(key));
      if (!secret) throw new Error("koan's server.key is damaged");
      if (!opens(secret))
        throw new Error("koan's server.key is not its database's");
      return;
    }
    if (!existsSync(pem))
      throw new Error("koan has neither a server.key nor an ed25519.pem");
    const secret = readFileSync(pem);
    if (!isEd25519(secret))
      throw new Error("koan's ed25519.pem is not an Ed25519 private key");
    if (!opens(secret)) throw new Error("koan's server.key is missing");
  });

/** Throws unless the archive holds an intact database with a user. */
export const validateDither = (input: Buffer) =>
  inspect(input, (dir) => {
    if (!checkDatabase(join(dir, "dither.db"), "SELECT 1 FROM users"))
      throw new Error("dither's database has no users");
  });

/**
 * Throws unless the archive holds an intact database with a wish, a ban or a buddy
 * in it. A new database gets messages, and an account from the stack, by itself.
 */
export const validateSeanced = (input: Buffer) =>
  inspect(input, (dir) => {
    const chosen =
      "SELECT 1 FROM wishes UNION ALL SELECT 1 FROM bans UNION ALL SELECT 1 FROM buddies";
    if (!checkDatabase(join(dir, "slsk.db"), chosen))
      throw new Error("séanced's database has no wishes, bans or buddies");
  });

/** Throws unless the dump is complete and has a saved login in it. */
export const validateGateway = (input: Buffer) =>
  inspect(input, (dir) => {
    const dump = readFileSync(join(dir, "mcp_gateway.sql"), "utf8");
    if (!dump.includes("\n-- PostgreSQL database dump complete\n"))
      throw new Error("The gateway's dump is cut short");
    if (!/^COPY public\.credentials .*;\n(?!\\\.)/m.test(dump))
      throw new Error("The gateway's dump has no saved logins");
  });

export const encrypt = (input: Buffer, recipient: string, file: string) =>
  execFileSync("age", ["-r", recipient, "-o", file], { input });

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

type Service = {
  copy: (dir: string) => void | Promise<void>;
  validate: (snapshot: Buffer) => unknown;
};

/**
 * Packs a copy that passes the service's check. One that fails is made again, once,
 * since the server can change files that belong together after one is copied and
 * before the other is, as koan does its database and key when it is given new keys.
 */
export async function takeSnapshot({ copy, validate }: Service, pause = 5000) {
  const attempt = async () => {
    const dir = mkdtempSync(join(tmpdir(), "state-"));
    try {
      await copy(dir);
      const snapshot = pack(dir);
      validate(snapshot);
      return snapshot;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    return await attempt();
  } catch (error) {
    // As text, since the error of a failed command also holds what it had written,
    // which can be the copy.
    console.error(`Copying again: ${error}`);
    await setTimeout(pause);
    return attempt();
  }
}

const services = new Map<string, Service>([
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
  ["mcp-gateway", { copy: dumpGateway, validate: validateGateway }],
]);

async function run() {
  const name = env("SERVICE");
  const service = services.get(name);
  if (!service) throw new Error(`Unknown service ${name}`);
  const snapshot = await takeSnapshot(service);
  const file = join(mkdtempSync(join(tmpdir(), "backup-")), "snapshot.age");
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
