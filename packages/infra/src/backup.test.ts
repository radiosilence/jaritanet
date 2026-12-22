import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  copyDither,
  copySeanced,
  pack,
  validateDither,
  validatePostgres,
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

it("copies séanced's database without its logs, whether it runs or not", async () => {
  const db = new DatabaseSync(join(from, "slsk.db"));
  db.exec(`PRAGMA journal_mode = wal; PRAGMA user_version = 13;
    CREATE TABLE accounts (username TEXT);
    CREATE TABLE jobs (title TEXT);
    INSERT INTO accounts VALUES ('someone');
    CREATE TABLE folder_days (opens INTEGER);
    CREATE TABLE share_events (kind TEXT);
    CREATE TABLE search_terms (term TEXT);
    CREATE TABLE uploads (id INTEGER);
    CREATE TABLE totals (uploads INTEGER);
    CREATE TABLE library_queue (ticket INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TRIGGER rollup AFTER INSERT ON share_events
      BEGIN INSERT INTO folder_days VALUES (1); END;
    CREATE TRIGGER count AFTER INSERT ON uploads
      BEGIN UPDATE totals SET uploads = uploads + 1; END;
    INSERT INTO totals VALUES (0);
    INSERT INTO uploads VALUES (1), (2);
    INSERT INTO share_events VALUES ('opened');
    INSERT INTO search_terms VALUES ('polar bear');
    INSERT INTO library_queue DEFAULT VALUES;
    DELETE FROM library_queue;`);
  await copySeanced(from, to);
  expect(() => validateSeanced(pack(to))).toThrow("no downloads");
  db.exec("INSERT INTO jobs VALUES ('an album')");

  const check = async () => {
    await copySeanced(from, to);
    validateSeanced(pack(to));
    const copy = new DatabaseSync(join(to, "slsk.db"));
    const read = (sql: string) => copy.prepare(sql).get();
    expect(read("PRAGMA user_version")).toEqual({ user_version: 13 });
    expect(
      read(`SELECT (SELECT count(*) FROM share_events) events,
        (SELECT count(*) FROM search_terms) terms,
        (SELECT count(*) FROM folder_days) days, (SELECT uploads FROM totals) uploads`),
    ).toEqual({ events: 0, terms: 0, days: 1, uploads: 2 });
    // A ticket already given out is not given out again, and the triggers work.
    copy.exec(`INSERT INTO library_queue DEFAULT VALUES;
      INSERT INTO uploads VALUES (3)`);
    expect(read("SELECT ticket, uploads FROM library_queue, totals")).toEqual({
      ticket: 2,
      uploads: 3,
    });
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

it("refuses a dump of Postgres that is empty or cut short", () => {
  const dump = (table: string, rows: string) =>
    `COPY public.other (id) FROM stdin;\n1\n\\.\n\nCOPY public.${table} (id, name) FROM stdin;\n${rows}\\.\n\n--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict x\n`;
  const validate = (gateway: string, hydra: string) => {
    writeFileSync(join(to, "mcp_gateway.sql"), gateway);
    writeFileSync(join(to, "hydra.sql"), hydra);
    return () => validatePostgres(pack(to));
  };
  const gateway = dump("credentials", "1\ta\n");
  const hydra = dump("hydra_oauth2_refresh", "1\tb\n");
  expect(validate(gateway, hydra)).not.toThrow();
  expect(validate(dump("credentials", ""), hydra)).toThrow("no credentials");
  expect(validate(gateway, dump("hydra_oauth2_refresh", ""))).toThrow(
    "no hydra_oauth2_refresh",
  );
  expect(validate(gateway, hydra.slice(0, -60))).toThrow("cut short");
});
