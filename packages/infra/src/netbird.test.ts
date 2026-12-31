import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  copyKoan,
  copyState,
  encrypt,
  pack,
  validateKoan,
  validateSnapshot,
} from "../../../apps/backup/backup.ts";
import { NetbirdCredentials, serverConfig, ownerGuard } from "./netbird.ts";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";

const denied = (path: string) =>
  [...ownerGuard.matchAll(/!(PathPrefix|Path)\(`([^`]+)`\)/g)].some(
    ([, kind, value]) =>
      value && (kind === "Path" ? path === value : path.startsWith(value)),
  );

it("keeps first-owner setup private while allowing setup keys", () => {
  expect(denied("/api/setup")).toBe(true);
  expect(denied("/api/setup/")).toBe(true);
  expect(denied("/api/setup-keys")).toBe(false);
  expect(denied("/api/setup-keys/42")).toBe(false);
});

const credentials = NetbirdCredentials.parse({
  NETBIRD_RELAY_SECRET: Buffer.alloc(32, 1).toString("base64"),
  NETBIRD_STORE_KEY: Buffer.alloc(32, 2).toString("base64"),
  NETBIRD_COOKIE_KEY: "a".repeat(32),
  NETBIRD_OWNER_HASH: "$2y$12$" + "x".repeat(53),
});

it("uses the stored keys and the bcrypt hash of the owner's password", () => {
  const config = serverConfig("https://bird.example", credentials);
  expect(config.server.auth.owner.password).toBe(
    credentials.NETBIRD_OWNER_HASH,
  );
  expect(config.server.store.encryptionKey).toBe(credentials.NETBIRD_STORE_KEY);
  expect(config.server.authSecret).toBe(credentials.NETBIRD_RELAY_SECRET);
  expect(config.server.auth.sessionCookieEncryptionKey).toBe(
    credentials.NETBIRD_COOKIE_KEY,
  );
  expect(config.server.reverseProxy.trustedPeers).toEqual(["10.42.0.0/16"]);
  expect(() =>
    NetbirdCredentials.parse({ ...credentials, NETBIRD_STORE_KEY: undefined }),
  ).toThrow();
});

it("checks both databases and reads the key fingerprint without storing the key", () => {
  const dir = mkdtempSync(join(tmpdir(), "netbird-test-"));
  const archive = () => execFileSync("tar", ["-czf", "-", "-C", dir, "."]);
  try {
    writeFileSync(join(dir, "store-id"), "a".repeat(64));
    for (const file of ["store.db", "idp.db"]) {
      const db = new DatabaseSync(join(dir, file));
      db.exec("CREATE TABLE accounts(id); CREATE TABLE peers(id)");
      db.close();
    }
    const store = new DatabaseSync(join(dir, "store.db"));
    store.exec("INSERT INTO accounts VALUES (1)");
    expect(() => validateSnapshot(archive())).toThrow("no peers");
    store.exec("DELETE FROM accounts; INSERT INTO peers VALUES (1)");
    expect(() => validateSnapshot(archive())).toThrow("no account");
    store.exec("INSERT INTO accounts VALUES (1)");
    store.close();
    expect(validateSnapshot(archive())).toBe("a".repeat(64));
    writeFileSync(join(dir, "idp.db"), "");
    expect(() => validateSnapshot(archive())).toThrow();
    writeFileSync(join(dir, "idp.db"), "not a database");
    expect(() => validateSnapshot(archive())).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("copies databases in use and restores them from the encrypted archive", async () => {
  const root = mkdtempSync(join(tmpdir(), "netbird-test-"));
  const from = join(root, "from");
  const to = join(root, "to");
  const file = join(root, "snapshot.age");
  mkdirSync(from);
  mkdirSync(to);
  const db = new DatabaseSync(join(from, "store.db"));
  try {
    db.exec(
      "CREATE TABLE accounts(id); INSERT INTO accounts VALUES (1); CREATE TABLE peers(id INTEGER); INSERT INTO peers VALUES (1)",
    );
    new DatabaseSync(join(from, "idp.db")).exec("CREATE TABLE users(id)");
    writeFileSync(join(from, "GeoLite2-City.mmdb"), "geo");
    // An open transaction leaves a journal beside the database and is not
    // part of the copy.
    db.exec("BEGIN IMMEDIATE; INSERT INTO peers VALUES (2)");
    await copyState(from, to);
    expect(readdirSync(to).toSorted()).toEqual([
      "GeoLite2-City.mmdb",
      "idp.db",
      "store.db",
    ]);
    const copy = new DatabaseSync(join(to, "store.db"));
    expect(copy.prepare("SELECT id FROM peers").all()).toEqual([{ id: 1 }]);
    copy.close();

    writeFileSync(join(to, "store-id"), "b".repeat(64));
    const key = execFileSync("age-keygen", { stdio: "pipe" });
    const recipient = execFileSync("age-keygen", ["-y"], { input: key });
    encrypt(pack(to), recipient.toString().trim(), file);
    const restored = execFileSync("age", ["-d", "-i", "-", file], {
      input: key,
    });
    expect(validateSnapshot(restored)).toBe("b".repeat(64));

    mkdirSync(join(from, "nested"));
    await expect(copyState(from, to)).rejects.toThrow();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("copies koan's database in use, its keys and settings, and nothing else", async () => {
  const root = mkdtempSync(join(tmpdir(), "koan-test-"));
  const from = join(root, "from");
  const to = join(root, "to");
  for (const dir of [from, to, join(from, "auth"), join(from, "covers")])
    mkdirSync(dir);
  const db = new DatabaseSync(join(from, "koan.db"));
  try {
    db.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE users(id); CREATE TABLE api_keys(device_key)",
    );
    writeFileSync(join(from, "auth", ".gitignore"), "*");
    writeFileSync(
      join(from, "auth", "ed25519.pem"),
      generateKeyPairSync("ed25519").privateKey.export({
        type: "pkcs8",
        format: "pem",
      }),
    );
    writeFileSync(join(from, "config.local.toml"), "settings");
    writeFileSync(join(from, "covers", "1.jpg"), "cover");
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
    rmSync(join(from, "config.local.toml"));
    rmSync(to, { recursive: true });
    mkdirSync(to);
    await copyKoan(from, to);
    validateKoan(pack(to));
    expect(readdirSync(to)).toContain("config.toml");
  } finally {
    if (db.isOpen) db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
