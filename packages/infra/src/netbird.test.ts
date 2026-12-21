import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validateSnapshot } from "../../../tools/netbird/state.ts";
import { NetbirdCredentials, serverConfig, ownerGuard } from "./netbird.ts";
import { execFileSync } from "node:child_process";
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
  NETBIRD_OWNER_PASSWORD: "y".repeat(40),
});

it("uses the stored keys and sends only the bcrypt hash to NetBird", () => {
  const config = serverConfig("https://bird.example", credentials);
  expect(config.server.auth.owner.password).toBe(
    credentials.NETBIRD_OWNER_HASH,
  );
  expect(JSON.stringify(config)).not.toContain(
    credentials.NETBIRD_OWNER_PASSWORD,
  );
  expect(config.server.store.encryptionKey).toBe(credentials.NETBIRD_STORE_KEY);
  expect(config.server.authSecret).toBe(credentials.NETBIRD_RELAY_SECRET);
  expect(config.server.auth.sessionCookieEncryptionKey).toBe(
    credentials.NETBIRD_COOKIE_KEY,
  );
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
      db.exec("CREATE TABLE peers(id INTEGER)");
      db.close();
    }
    expect(validateSnapshot(archive())).toBe("a".repeat(64));
    writeFileSync(join(dir, "idp.db"), "");
    expect(() => validateSnapshot(archive())).toThrow();
    writeFileSync(join(dir, "idp.db"), "not a database");
    expect(() => validateSnapshot(archive())).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
