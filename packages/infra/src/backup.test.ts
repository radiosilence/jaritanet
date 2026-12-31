import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  copyDither,
  copySeanced,
  pack,
  validateDither,
  validateGateway,
  validateKoan,
  validateSeanced,
} from "../../../apps/backup/backup.ts";

let root: string;
let from: string;
let to: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "backup-test-"));
  from = join(root, "from");
  to = join(root, "to");
  mkdirSync(from);
  mkdirSync(to);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("copies what people chose in séanced, whether it runs or not", async () => {
  const db = new DatabaseSync(join(from, "slsk.db"));
  db.exec(`PRAGMA journal_mode = wal; PRAGMA user_version = 13;
    CREATE TABLE accounts (username TEXT);
    CREATE TABLE ban_patterns (pattern TEXT);
    CREATE TABLE bans (username TEXT);
    CREATE TABLE buddies (username TEXT);
    CREATE TABLE interests (item TEXT);
    CREATE TABLE messages (body TEXT);
    CREATE TABLE profiles (description TEXT);
    CREATE TABLE rooms (name TEXT);
    CREATE TABLE jobs (id INTEGER PRIMARY KEY, status TEXT);
    CREATE TABLE wishes (query TEXT, searched_at TEXT,
      job_id INTEGER REFERENCES jobs (id), found INTEGER);
    CREATE INDEX by_job ON wishes (job_id);
    CREATE TABLE share_events (kind TEXT);
    INSERT INTO accounts VALUES ('me');
    INSERT INTO messages VALUES ('hello');
    INSERT INTO share_events VALUES ('opened');
    INSERT INTO jobs VALUES (1, 'imported'), (2, 'failed'), (3, 'cancelled');`);
  await copySeanced(from, to);
  expect(() => validateSeanced(pack(to))).toThrow("no wishes");
  db.exec(`INSERT INTO wishes VALUES
    ('open', 'today', NULL, 9), ('granted', 'today', 1, 1), ('cancelled', 'today', 3, 1), ('failed', 'today', 2, 1)`);

  const check = async () => {
    await copySeanced(from, to);
    validateSeanced(pack(to));
    const copy = new DatabaseSync(join(to, "slsk.db"), { readOnly: true });
    const read = (sql: string) => {
      const statement = copy.prepare(sql);
      statement.setReturnArrays(true);
      return statement.all();
    };
    expect(read("PRAGMA user_version")).toEqual([[13]]);
    expect(read("SELECT * FROM wishes")).toEqual([
      ["open", null, null, null],
      ["failed", null, null, null],
    ]);
    expect(read("SELECT body FROM messages")).toEqual([["hello"]]);
    for (const table of ["accounts", "jobs", "share_events"])
      expect(read(`SELECT * FROM ${table}`)).toEqual([]);
    copy.close();
  };
  await check();
  db.close();
  await check();
});

it("copies dither's database with what is still in its log", async () => {
  const db = new DatabaseSync(join(from, "dither.db"));
  db.exec("PRAGMA journal_mode = wal; CREATE TABLE users (id INTEGER)");
  await copyDither(from, to);
  expect(() => validateDither(pack(to))).toThrow("no users");
  db.exec("INSERT INTO users VALUES (1)");
  await copyDither(from, to);
  validateDither(pack(to));
  db.close();
});

it("refuses a dump of the gateway that is empty or cut short", () => {
  const validate = (rows: string, cut?: number) => {
    const dump = `COPY public.credentials (sub, enc_secret) FROM stdin;\n${rows}\\.\n\nCOPY public.other (id) FROM stdin;\n1\n\\.\n\n--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict x\n`;
    writeFileSync(join(to, "mcp_gateway.sql"), dump.slice(0, cut));
    return () => validateGateway(pack(to));
  };
  expect(validate("someone\tsealed\n")).not.toThrow();
  expect(validate("")).toThrow("no saved logins");
  expect(validate("someone\tsealed\n", -60)).toThrow("cut short");
});

describe("koan's keys", () => {
  const pem = generateKeyPairSync("ed25519")
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const secret = randomBytes(32).toString("hex");
  const made = `tokens ${secret}\nsealing ${randomBytes(32).toString("hex")}\n`;
  // An upgraded server's sealing secret is the bytes of its PEM.
  const upgraded = `tokens ${secret}\nsealing ${Buffer.from(pem).toString("hex")}\n`;
  const deviceKey = {
    old: randomBytes(32).toString("base64"),
    new: generateKeyPairSync("ml-dsa-65")
      .publicKey.export({ type: "spki", format: "der" })
      .toString("base64"),
  };

  /** Checks a backup with these files in `auth`, and one device registered. */
  const validate = (
    auth: { "server.key"?: string; "ed25519.pem"?: string },
    device: keyof typeof deviceKey = "old",
  ) => {
    const db = new DatabaseSync(join(to, "koan.db"));
    db.exec(`CREATE TABLE users (id); INSERT INTO users VALUES (1);
      CREATE TABLE api_keys (device_key TEXT); INSERT INTO api_keys VALUES (NULL)`);
    db.prepare("INSERT INTO api_keys VALUES (?)").run(deviceKey[device]);
    db.close();
    mkdirSync(join(to, "auth"));
    for (const [file, text] of Object.entries(auth))
      writeFileSync(join(to, "auth", file), text);
    return () => validateKoan(pack(to));
  };

  it("accepts a server that was never upgraded", () => {
    expect(validate({ "ed25519.pem": pem })).not.toThrow();
  });

  it("accepts an upgraded server", () => {
    expect(
      validate({ "server.key": upgraded, "ed25519.pem": pem }, "new"),
    ).not.toThrow();
  });

  it("accepts a new server, or one given new keys", () => {
    expect(validate({ "server.key": made }, "new")).not.toThrow();
  });

  it("ignores a damaged PEM that server.key has replaced", () => {
    expect(
      validate({ "server.key": upgraded, "ed25519.pem": "" }),
    ).not.toThrow();
  });

  it("refuses a server with neither file", () => {
    expect(validate({})).toThrow("neither a server.key nor an ed25519.pem");
  });

  it.each(["", "damaged", pem.slice(0, 60)])(
    "refuses a damaged PEM that is in use (%#)",
    (damaged) => {
      expect(validate({ "ed25519.pem": damaged })).toThrow();
    },
  );

  it.each([
    "",
    "\n",
    "\0".repeat(made.length),
    secret,
    `tokens ${secret}\n`,
    `sealing ${secret}\ntokens ${secret}\n`,
    `tokens ${secret}\nsealing ${secret.slice(2)}\n`,
    `tokens ${secret}\nsealing ${"x".repeat(64)}\n`,
    `${made}more\n`,
    // Still 32 bytes or more, so koan itself would take it.
    upgraded.slice(0, -21),
  ])("refuses a damaged server.key, whatever the PEM (%#)", (damaged) => {
    const check = validate({ "server.key": damaged, "ed25519.pem": pem });
    // The whole message, which goes to Telegram and so must not quote the file.
    expect(check).toThrow(/^koan's server\.key is empty or damaged$/);
  });

  it("refuses an upgraded server that lost server.key", () => {
    expect(validate({ "ed25519.pem": pem }, "new")).toThrow(
      "server.key is missing",
    );
  });
});
