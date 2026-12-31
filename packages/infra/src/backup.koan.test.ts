import { execFileSync } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { format } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  copyKoan,
  pack,
  takeSnapshot,
  validateKoan,
} from "../../../apps/backup/backup.ts";

let root: string;
let from: string;
let to: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "koan-test-"));
  from = join(root, "from");
  to = join(root, "to");
  mkdirSync(from);
  mkdirSync(to);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const pemOf = ({ privateKey }: { privateKey: KeyObject }) =>
  privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const tail = (der: Buffer) => der.subarray(-32);

/** A PEM as koan made one: CRLF, and with the public key after the private one. */
const koanPem = (paired = true) => {
  const pair = generateKeyPairSync("ed25519");
  const { publicKey } = paired ? pair : generateKeyPairSync("ed25519");
  const der = Buffer.concat([
    Buffer.from("3051020101300506032b657004220420", "hex"),
    tail(pair.privateKey.export({ type: "pkcs8", format: "der" })),
    Buffer.from("812100", "hex"),
    tail(publicKey.export({ type: "spki", format: "der" })),
  ]);
  const lines = der.toString("base64").replace(/.{64}/g, "$&\n");
  return pemOf(pair)
    .replace(/\n.*\n/, `\n${lines}\n`)
    .replaceAll("\n", "\r\n");
};

const signed = (secrets: string) =>
  `${secrets}sha256 ${createHash("sha256").update(secrets).digest("hex")}\n`;
const file = (
  sealing: Buffer | string,
  tokens: Buffer | string = randomBytes(32),
) =>
  signed(
    `tokens ${Buffer.from(tokens).toString("hex")}\nsealing ${Buffer.from(sealing).toString("hex")}\n`,
  );
const verifierOf = (sealing: Buffer | string) =>
  Buffer.from(
    hkdfSync("sha256", sealing, "koan", "sealing key check v1", 32),
  ).toString("hex");

type Auth = { "server.key"?: string; "ed25519.pem"?: string };

/** The tables of koan's that its copy reads by name, with only the columns it reads. */
const LIBRARY = `
  CREATE TABLE IF NOT EXISTS artists (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE IF NOT EXISTS albums (id INTEGER PRIMARY KEY, artist_id INTEGER REFERENCES artists(id));
  CREATE TABLE IF NOT EXISTS tracks (id INTEGER PRIMARY KEY,
    album_id INTEGER REFERENCES albums(id), artist_id INTEGER REFERENCES artists(id));
  CREATE TABLE IF NOT EXISTS local_files (path TEXT PRIMARY KEY, track_id INTEGER REFERENCES tracks(id), mtime INTEGER);
  CREATE TABLE IF NOT EXISTS remote_entries (track_id INTEGER REFERENCES tracks(id));
  CREATE TABLE IF NOT EXISTS track_credits (track_id INTEGER REFERENCES tracks(id), artist_id INTEGER REFERENCES artists(id));
  CREATE TABLE IF NOT EXISTS album_credits (album_id INTEGER REFERENCES albums(id), artist_id INTEGER REFERENCES artists(id));
  CREATE TABLE IF NOT EXISTS shares (id TEXT PRIMARY KEY, kind TEXT, subject_id INTEGER, start_track_id INTEGER);
  CREATE TABLE IF NOT EXISTS remote_servers (url TEXT, library_version INTEGER, library_cursor TEXT, gathered_cursor TEXT);
  CREATE TABLE IF NOT EXISTS library_changes (seq INTEGER PRIMARY KEY, kind TEXT, uid TEXT);
  CREATE TABLE IF NOT EXISTS play_history (id INTEGER PRIMARY KEY AUTOINCREMENT, track_id INTEGER REFERENCES tracks(id));
`;

/** Writes koan's state, with the verifier given or, for null, its table empty. */
const write = (dir: string, auth: Auth, verifier?: string | null) => {
  const db = new DatabaseSync(join(dir, "koan.db"));
  db.exec(`${LIBRARY} CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY);
    INSERT OR IGNORE INTO users VALUES (1)`);
  if (verifier !== undefined)
    db.exec(`CREATE TABLE IF NOT EXISTS koan_auth_sealing
        (id INTEGER PRIMARY KEY CHECK (id = 1), verifier TEXT NOT NULL);
      DELETE FROM koan_auth_sealing`);
  if (verifier)
    db.prepare("INSERT INTO koan_auth_sealing VALUES (1, ?)").run(verifier);
  db.close();
  rmSync(join(dir, "auth"), { recursive: true, force: true });
  mkdirSync(join(dir, "auth"), { mode: 0o700 });
  for (const [name, text] of Object.entries(auth))
    writeFileSync(join(dir, "auth", name), text, { mode: 0o600 });
};
const validate = (auth: Auth, verifier?: string | null) => {
  write(to, auth, verifier);
  return () => validateKoan(pack(to));
};

const pem = koanPem();
const secret = randomBytes(32);

it("reads the file and the verifier that koan's own tests expect", () => {
  const known = `tokens ${"01".repeat(32)}\nsealing ${"07".repeat(32)}\nsha256 4e944432d7f399ea9d5969b17994815c5b87c11b4d630a839f4e67bb57358762\n`;
  const verifier =
    "8523cb93366dd989b51e0cb8cfbef513cd0607e434edce5bdb8451e74ee9848a";
  expect(validate({ "server.key": known }, verifier)).not.toThrow();
});

it.each([
  ["with koan's own PEM", pem],
  ["with a PEM made by OpenSSL", pemOf(generateKeyPairSync("ed25519"))],
])("accepts a server that was never upgraded, %s", (_, own) => {
  expect(validate({ "ed25519.pem": own })).not.toThrow();
});

it.each([
  ["its PEM", { "ed25519.pem": pem }],
  ["no PEM", {}],
  ["a damaged PEM", { "ed25519.pem": "damaged" }],
  ["a PEM an older koan made since", { "ed25519.pem": koanPem() }],
])("accepts an upgraded server with %s", (_, beside) => {
  expect(
    validate({ "server.key": file(pem), ...beside }, verifierOf(pem)),
  ).not.toThrow();
});

it("accepts a new server, or one given new keys", () => {
  expect(
    validate({ "server.key": file(secret) }, verifierOf(secret)),
  ).not.toThrow();
});

it.each([undefined, null])(
  "accepts a server.key its database has no verifier for yet (%s)",
  (none) => {
    expect(validate({ "server.key": file(secret) }, none)).not.toThrow();
  },
);

it("accepts a lost server.key that koan makes from the PEM again", () => {
  expect(validate({ "ed25519.pem": pem }, verifierOf(pem))).not.toThrow();
});

it.each([undefined, verifierOf(secret)])(
  "refuses a server with neither file",
  (verifier) => {
    expect(validate({}, verifier)).toThrow(
      "neither a server.key nor an ed25519.pem",
    );
  },
);

it("refuses a lost server.key when the PEM is not what it was", () => {
  expect(validate({ "ed25519.pem": pem }, verifierOf(secret))).toThrow(
    /^koan's server\.key is missing$/,
  );
});

it.each([
  ["empty", ""],
  ["cut short", pem.slice(0, 90)],
  ["whose halves do not match", koanPem(false)],
  ["for X25519", pemOf(generateKeyPairSync("x25519"))],
  ["for RSA", pemOf(generateKeyPairSync("rsa", { modulusLength: 2048 }))],
])("refuses a PEM %s", (_, bad) => {
  expect(validate({ "ed25519.pem": bad })).toThrow(
    /^koan's ed25519\.pem is not an Ed25519 private key$/,
  );
});

const whole = file(pem);
const [tokens = "", sealing = "", digest = ""] = whole.split("\n");
it.each([
  ["empty", ""],
  ["cut to its first line", `${tokens}\n`],
  ["cut to its secrets", `${tokens}\n${sealing}\n`],
  ["cut inside a secret", whole.slice(0, 200)],
  ["cut inside its checksum", whole.slice(0, -10)],
  ["without its last line feed", whole.slice(0, -1)],
  // Whole lines, and a secret that is still 32 bytes or more.
  ["with a shorter secret", `${tokens}\n${sealing.slice(0, -20)}\n${digest}\n`],
  [
    "with another checksum",
    `${tokens}\n${sealing}\nsha256 ${"0".repeat(64)}\n`,
  ],
  ["with a byte order mark", `${whole}\uFEFF`],
  ["with another line", `${whole}\n`],
  ["with CRLF", whole.replaceAll("\n", "\r\n")],
  [
    "in capitals",
    signed(`tokens ${tokens.slice(7).toUpperCase()}\n${sealing}\n`),
  ],
  ["with a space", signed(`tokens  ${tokens.slice(7)}\n${sealing}\n`)],
  ["with a tab", signed(`${tokens}\t\n${sealing}\n`)],
  ["with its lines swapped", signed(`${sealing}\n${tokens}\n`)],
  ["with half a byte", signed(`${tokens}\n${sealing}0\n`)],
  ["with zeros for tokens", file(pem, Buffer.alloc(32))],
  ["with zeros for sealing", file(Buffer.alloc(32))],
  ["with short tokens", file(pem, randomBytes(31))],
  ["with long tokens", file(pem, randomBytes(33))],
  ["with short sealing", file(randomBytes(31))],
  ["with long sealing that is no PEM", file(randomBytes(64))],
  ["with another kind of PEM", file(pemOf(generateKeyPairSync("x25519")))],
])("refuses a server.key %s, whatever the PEM", (_, bad) => {
  // The whole message, which goes to Telegram and must not quote the file.
  expect(
    validate({ "server.key": bad, "ed25519.pem": pem }, verifierOf(pem)),
  ).toThrow(/^koan's server\.key is damaged$/);
});

it("refuses another server's key, whatever the PEM", () => {
  expect(
    validate(
      { "server.key": file(secret), "ed25519.pem": pem },
      verifierOf(pem),
    ),
  ).toThrow(/^koan's server\.key is not its database's$/);
});

/** Copies koan as `regenerate-keys` runs, between its database and its keys. */
const copyDuring = (races: number) => {
  write(from, { "server.key": file(pem), "ed25519.pem": pem }, verifierOf(pem));
  const copy = vi.fn(async (dir: string) => {
    await copyKoan(from, dir);
    if (copy.mock.calls.length > races) return;
    const made = randomBytes(32);
    write(from, { "server.key": file(made) }, verifierOf(made));
    rmSync(join(dir, "auth"), { recursive: true });
    cpSync(join(from, "auth"), join(dir, "auth"), { recursive: true });
  });
  return copy;
};

const mockLog = () => vi.spyOn(console, "error").mockImplementation(() => {});

it("copies again when the keys changed during the copy", async () => {
  const log = mockLog();
  const copy = copyDuring(1);
  const snapshot = await takeSnapshot({ copy, validate: validateKoan }, 0);
  expect(copy).toHaveBeenCalledTimes(2);
  expect(log.mock.calls).toEqual([
    ["Copying again: Error: koan's server.key is not its database's"],
  ]);
  expect(() => validateKoan(snapshot)).not.toThrow();
});

it("fails when a second copy does not match either", async () => {
  mockLog();
  const copy = copyDuring(2);
  await expect(
    takeSnapshot({ copy, validate: validateKoan }, 0),
  ).rejects.toThrow(/^koan's server\.key is not its database's$/);
  expect(copy).toHaveBeenCalledTimes(2);
});

it("logs why a first copy failed, and not what its command had written", async () => {
  const log = mockLog();
  const copy = vi.fn(() => {
    if (copy.mock.calls.length > 1) return;
    execFileSync("sh", ["-c", "cat; echo reason >&2; exit 1"], {
      input: "contents",
      encoding: "utf8",
      stdio: "pipe",
    });
  });
  await takeSnapshot({ copy, validate: () => {} }, 0);
  const lines = log.mock.calls.map((line) => format(...line));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(
    /^Copying again: Error: Command failed: .*\nreason\n$/,
  );
  expect(lines[0]).not.toContain("contents");
  const [logged = 0] = log.mock.invocationCallOrder;
  expect(logged).toBeLessThan(copy.mock.invocationCallOrder[1] ?? 0);
});

it("copies server.key as private as it was", async () => {
  write(from, { "server.key": file(secret) }, verifierOf(secret));
  await copyKoan(from, to);
  const mode = (path: string) => statSync(join(to, path)).mode & 0o777;
  expect(mode("auth")).toBe(0o700);
  expect(mode("auth/server.key")).toBe(0o600);
  expect(readFileSync(join(to, "auth", "server.key"))).toEqual(
    readFileSync(join(from, "auth", "server.key")),
  );
});

it("copies koan's database in use, its keys and settings, and nothing else", async () => {
  write(from, { "ed25519.pem": pem });
  writeFileSync(join(from, "config.local.toml"), "settings");
  mkdirSync(join(from, "covers"));
  writeFileSync(join(from, "covers", "1.jpg"), "cover");
  const db = new DatabaseSync(join(from, "koan.db"));
  try {
    db.exec("PRAGMA journal_mode = WAL; DELETE FROM users");
    await copyKoan(from, to);
    expect(() => validateKoan(pack(to))).toThrow("no users");
    // Still in the write-ahead log, which a copy of the file would miss.
    db.exec("INSERT INTO users VALUES (1)");
    await copyKoan(from, to);
    validateKoan(pack(to));
    expect(readdirSync(to).toSorted()).toEqual([
      "auth",
      "config.local.toml",
      "koan.db",
    ]);
    rmSync(join(to, "auth", "ed25519.pem"));
    expect(() => validateKoan(pack(to))).toThrow("ed25519.pem");

    // Stopped, with its log gone, and a setting changed since.
    db.close();
    writeFileSync(join(from, "config.toml"), "setting");
    rmSync(to, { recursive: true });
    mkdirSync(to);
    await copyKoan(from, to);
    validateKoan(pack(to));
    expect(readdirSync(to)).toContain("config.toml");
  } finally {
    if (db.isOpen) db.close();
  }
});

it("copies the music that something refers to, and a table it does not know", async () => {
  write(from, { "ed25519.pem": pem });
  const db = new DatabaseSync(join(from, "koan.db"));
  db.exec(`PRAGMA user_version = 41;
    INSERT INTO artists (id) VALUES (1), (2), (3);
    INSERT INTO albums VALUES (10, 1), (20, 2), (30, 3);
    INSERT INTO tracks VALUES (100, 10, 1), (101, 10, 1), (200, 20, 2), (300, 30, 3);
    INSERT INTO local_files SELECT id, id, 5 FROM tracks;
    CREATE TABLE notes (track_id INTEGER REFERENCES tracks(id), text TEXT);
    INSERT INTO notes VALUES (101, 'written by someone'), (NULL, 'about nothing');
    INSERT INTO shares VALUES ('a', 'artist', 2, NULL);
    CREATE TABLE scan_cache (path TEXT, track_id INTEGER REFERENCES tracks(id));
    INSERT INTO scan_cache VALUES ('300', 300);
    CREATE TRIGGER noted AFTER INSERT ON notes BEGIN DELETE FROM users; END`);
  db.close();
  await copyKoan(from, to);
  const copy = new DatabaseSync(join(to, "koan.db"));
  const all = (sql: string) =>
    copy
      .prepare(sql)
      .all()
      .map((row) => Object.values(row));
  expect(all("SELECT * FROM tracks")).toEqual([
    [101, 10, 1],
    [200, 20, 2],
  ]);
  expect(all("SELECT * FROM local_files")).toEqual([
    ["101", 101, null],
    ["200", 200, null],
  ]);
  expect(all("SELECT id FROM artists")).toEqual([[1], [2]]);
  expect(all("SELECT text FROM notes")).toHaveLength(2);
  expect(all("SELECT * FROM scan_cache")).toEqual([]);
  expect(all("SELECT name FROM sqlite_schema WHERE type = 'trigger'")).toEqual([
    ["noted"],
  ]);
  expect(all("PRAGMA user_version")).toEqual([[41]]);
  expect(() => validateKoan(pack(to))).not.toThrow();
  copy.exec("PRAGMA foreign_keys = OFF; DELETE FROM tracks WHERE id = 101");
  copy.close();
  expect(() => validateKoan(pack(to))).toThrow(
    "koan's copy refers to rows it does not hold",
  );
});
