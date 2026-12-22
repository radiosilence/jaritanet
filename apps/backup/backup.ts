/**
 * Copies NetBird's state while its server runs, checks the copy, encrypts it to
 * a public key and uploads it. `tools/netbird/state.ts` checks a restored copy
 * with the same `validateSnapshot`.
 *
 * Imports nothing outside Node, since the image holds only this file.
 */
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";

export const options = { maxBuffer: 256 * 1024 * 1024 };

/**
 * Copies a flat directory. Databases go through SQLite's online backup in a
 * single step, so each is consistent while something else writes to it. Two of
 * them can be moments apart. A subdirectory is an error rather than an omission.
 */
export async function copyState(from: string, to: string) {
  for (const file of readdirSync(from)) {
    if (/-(journal|wal|shm)$/.test(file)) continue;
    if (!file.endsWith(".db")) {
      copyFileSync(join(from, file), join(to, file));
      continue;
    }
    const db = new DatabaseSync(join(from, file), {
      readOnly: true,
      timeout: 10_000,
    });
    try {
      await backup(db, join(to, file), { rate: 2 ** 30 });
    } finally {
      db.close();
    }
  }
}

export const pack = (dir: string) =>
  execFileSync("tar", ["-czf", "-", "-C", dir, "."], options);

/**
 * Throws unless the archive is safe to extract and holds intact databases and
 * at least one account and peer.
 * Returns the fingerprint of the key its store is encrypted with.
 */
export function validateSnapshot(input: Buffer) {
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
  const dir = mkdtempSync(join(tmpdir(), "netbird-"));
  try {
    tar("-xzf", "-", "-C", dir);
    for (const file of ["store.db", "idp.db"]) {
      if (!statSync(join(dir, file)).size)
        throw new Error("Empty NetBird database");
      const db = new DatabaseSync(join(dir, file), { readOnly: true });
      try {
        if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
          throw new Error("Invalid NetBird database");
        // A server that lost its state starts an empty one, which is intact.
        if (
          file === "store.db" &&
          !db.prepare("SELECT 1 FROM accounts, peers").get()
        )
          throw new Error("NetBird's store has no account or no peers");
      } finally {
        db.close();
      }
    }
    const id = readFileSync(join(dir, "store-id"), "utf8").trim();
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid store key id");
    return id;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const encrypt = (input: Buffer, recipient: string, file: string) =>
  execFileSync("age", ["-r", recipient, "-o", file], { input });

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

async function run() {
  const work = mkdtempSync(join(tmpdir(), "backup-"));
  const state = mkdtempSync(join(work, "state-"));
  await copyState("/state", state);
  writeFileSync(join(state, "store-id"), env("STORE_ID"));
  const snapshot = pack(state);
  validateSnapshot(snapshot);
  const file = join(work, "snapshot.age");
  encrypt(snapshot, env("BACKUP_RECIPIENT"), file);
  const name = `netbird/${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}.tar.gz.age`;
  // As configuration on stdin, since other processes can read arguments.
  execFileSync("curl", ["-fsS", "--config", "-"], {
    input: `url = "${env("BACKUP_URL")}/${name}"
upload-file = "${file}"
user = "${env("AWS_ACCESS_KEY_ID")}:${env("AWS_SECRET_ACCESS_KEY")}"
aws-sigv4 = "aws:amz:auto:s3"
header = "If-None-Match: *"
retry = 3
max-time = 120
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
        text: `NetBird backup failed: ${error}`.slice(0, 4000),
      }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!ok) throw new Error(`Telegram answered ${status}`);
}

if (import.meta.main) await run().catch(report);
