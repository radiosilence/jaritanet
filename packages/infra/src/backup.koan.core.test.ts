import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copyKoan, pack, validateKoan } from "../../../apps/backup/backup.ts";
import { VERSIONS } from "./versions.ts";

/**
 * Restores a copy of made-up data into the koan that is deployed, and has it scan.
 *
 * What a copy leaves out rests on how koan's scan recognises a file, which only koan
 * can show. A new koan that recognises files another way fails here, on the pull
 * request or commit that moves its pin.
 *
 * Outside CI it is skipped when docker cannot run the image.
 */
const IMAGE = `ghcr.io/radiosilence/koan:${VERSIONS.koan}`;

const docker = (args: string[], timeout: number) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", timeout });

const runs = (args: string[], timeout: number) => {
  try {
    docker(args, timeout);
    return true;
  } catch {
    return false;
  }
};

const runnable =
  Boolean(process.env.CI) ||
  (runs(["version"], 10_000) &&
    (runs(["image", "inspect", IMAGE], 10_000) ||
      runs(["pull", "--quiet", IMAGE], 120_000)));

const chunk = (id: string, body: Buffer) => {
  const head = Buffer.alloc(8);
  head.write(id);
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
};

/** A quarter of a second of silence, as a WAV file with tags. */
const wav = (tags: Record<string, string>) => {
  const format = Buffer.alloc(16);
  format.writeUInt16LE(1, 0);
  format.writeUInt16LE(1, 2);
  format.writeUInt32LE(8000, 4);
  format.writeUInt32LE(16_000, 8);
  format.writeUInt16LE(2, 12);
  format.writeUInt16LE(16, 14);
  const info = Object.entries(tags).map(([id, text]) =>
    chunk(id, Buffer.from(`${text}\0`)),
  );
  return chunk(
    "RIFF",
    Buffer.concat([
      Buffer.from("WAVE"),
      chunk("fmt ", format),
      chunk("LIST", Buffer.concat([Buffer.from("INFO"), ...info])),
      chunk("data", Buffer.alloc(4000)),
    ]),
  );
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "koan-core-"));
  for (const state of ["live", "copy"]) mkdirSync(join(root, state));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const koan = (state: string, ...args: string[]) =>
  docker(
    [
      "run",
      "--rm",
      "--network=none",
      `--user=${process.getuid?.()}`,
      "--env=KOAN_USERNAME=someone",
      "--env=KOAN_PASSWORD=made-up-password",
      `--volume=${join(root, state)}:/config`,
      `--volume=${join(root, `${state}-music`)}:/music:ro`,
      "--entrypoint=koan",
      IMAGE,
      ...args,
    ],
    60_000,
  );

const open = <T>(state: string, use: (db: DatabaseSync) => T) => {
  const db = new DatabaseSync(join(root, state, "koan.db"));
  try {
    return use(db);
  } finally {
    db.close();
  }
};

/** What people made, with the music each entry leads to rather than its number. */
const made = (state: string) =>
  open(state, (db) =>
    Object.fromEntries(
      Object.entries({
        playlist: `SELECT name, position, title, tracks.uid FROM playlists
          JOIN playlist_tracks ON playlist_id = playlists.id
          JOIN tracks ON tracks.id = track_id ORDER BY position`,
        plays: `SELECT played_at, user_id, title, uid FROM play_history
          JOIN tracks ON tracks.id = track_id ORDER BY played_at`,
        favourites: `SELECT title, uid FROM favourites JOIN tracks ON tracks.id = track_id`,
        albums: `SELECT title, uid FROM favourite_albums JOIN albums ON albums.id = album_id`,
        artists: `SELECT name, uid FROM favourite_artists JOIN artists ON artists.id = artist_id`,
        ratings: `SELECT rating, title, uid FROM track_ratings JOIN tracks ON tracks.id = track_id`,
        share: `SELECT shares.id, albums.title, albums.uid, tracks.title AS track FROM shares
          JOIN albums ON albums.id = subject_id JOIN share_tracks ON share_id = shares.id
          JOIN tracks ON tracks.id = track_id ORDER BY position`,
        accounts: "SELECT username, password_hash, role FROM users",
      }).map(([name, sql]) => [name, db.prepare(sql).all()]),
    ),
  );

const titles = (state: string) =>
  open(state, (db) =>
    db
      .prepare("SELECT title FROM tracks ORDER BY title")
      .all()
      .map((row) => row.title),
  );

describe.skipIf(!runnable)("a restored copy of koan, after a scan", () => {
  beforeAll(() => {
    if (!runs(["image", "inspect", IMAGE], 10_000))
      docker(["pull", "--quiet", IMAGE], 170_000);
  }, 180_000);

  it("has every playlist, play and favourite on the right music", async () => {
    const all: string[] = [];
    for (const artist of ["Ash", "Birch", "Cedar", "Dogwood"])
      for (const album of ["Leaf", "Root"])
        for (const number of [1, 2, 3]) {
          const title = `${artist} ${album} ${number}`;
          const path = join(root, "live-music", artist, album, `${number}.wav`);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(
            path,
            wav({
              INAM: title,
              IART: artist,
              IPRD: `${artist} ${album}`,
              ITRK: String(number),
            }),
          );
          all.push(title);
        }
    koan("live", "auth", "setup", "--non-interactive");
    koan("live", "scan", "/music");
    expect(titles("live")).toEqual(all);
    open("live", (db) => {
      const track = "(SELECT id FROM tracks WHERE title = ";
      db.exec(`INSERT INTO playlists (id, name, user_id) VALUES (7, 'Evening', 1);
        INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES
          (7, 0, ${track}'Birch Root 2')), (7, 1, ${track}'Ash Leaf 3'));
        INSERT INTO play_history (track_id, played_at, user_id) VALUES
          (${track}'Ash Leaf 3'), 100, 1), (${track}'Ash Root 1'), 200, 1);
        INSERT INTO favourites (user_id, track_id) VALUES (1, ${track}'Birch Leaf 1'));
        INSERT INTO track_ratings (user_id, track_id, rating)
          VALUES (1, ${track}'Birch Leaf 1'), 4);
        INSERT INTO favourite_albums (user_id, album_id)
          SELECT 1, id FROM albums WHERE title = 'Cedar Leaf';
        INSERT INTO favourite_artists (user_id, artist_id)
          SELECT 1, id FROM artists WHERE name = 'Dogwood';
        INSERT INTO shares (id, created_at, kind, subject_id, user_id)
          SELECT 'abc', 1, 'album', id, 1 FROM albums WHERE title = 'Cedar Root';
        INSERT INTO share_tracks VALUES ('abc', 0, ${track}'Cedar Root 2'))`);
    });
    const before = made("live");
    expect(Object.values(before).map((rows) => rows.length)).toEqual([
      2, 2, 1, 1, 1, 1, 1, 1,
    ]);

    await copyKoan(join(root, "live"), join(root, "copy"));
    validateKoan(pack(join(root, "copy")));
    // Four that something names, one for each of the album, artist and share, and
    // the one in the share. Which one stands for an album varies with the scan.
    expect(titles("copy").length).toBeLessThanOrEqual(8);
    expect(titles("copy")).not.toContain("Birch Root 3");

    // One file moves between the copy and the restore. In a directory of its own,
    // since Docker on a Mac goes on seeing the old name for a moment.
    const music = join(root, "copy-music");
    cpSync(join(root, "live-music"), music, {
      recursive: true,
      preserveTimestamps: true,
    });
    renameSync(
      join(music, "Ash", "Leaf", "3.wav"),
      join(music, "Ash", "Leaf", "03 moved.wav"),
    );
    koan("copy", "scan", "/music");
    expect(made("copy")).toEqual(before);
    expect(titles("copy")).toEqual(all);
    // From the search index, for a track the copy held and one it did not.
    expect(koan("copy", "search", "Birch Root 2")).toContain("Birch Root 2");
    expect(koan("copy", "search", "Birch Root 3")).toContain("Birch Root 3");
  }, 180_000);
});
