import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  KOAN_DERIVED,
  KOAN_INDEX,
  copyKoan,
  pack,
  validateKoan,
} from "../../../apps/backup/backup.ts";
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

/** koan's tables that are copied whole. */
const WHOLE = [
  "album_ratings",
  "api_keys",
  "app_passwords",
  "artist_ratings",
  "bookmarks",
  "dsp_dismissed",
  "dsp_files",
  "dsp_local",
  "dsp_profiles",
  "dsp_sync_cursor",
  "dsp_synced",
  "favourite_albums",
  "favourite_artists",
  "favourite_outbox",
  "favourite_server_stars",
  "favourites",
  "history_outbox",
  "koan_auth_schema",
  "koan_auth_sealing",
  "library_folders",
  "link_activities",
  "link_devices",
  "link_grants",
  "link_handles",
  "link_orders",
  "link_tv",
  "organize_log",
  "play_history",
  "play_history_forgotten",
  "play_queue_entries",
  "play_queues",
  "playback_position",
  "playback_state",
  "playlist_tracks",
  "playlists",
  "recovery_codes",
  "remote_servers",
  "scrobble_outbox",
  "scrobble_services",
  "second_factor_misses",
  "security_keys",
  "share_tracks",
  "shares",
  "totp",
  "track_ratings",
  "users",
];

/** The columns of the tables of which only the rows that something names are copied. */
const INDEX_COLUMNS: Record<string, string[]> = {
  artists: ["id", "mbid", "name", "name_key", "remote_id", "sort_name", "uid"],
  albums: [
    "added_at",
    "artist_id",
    "codec",
    "date",
    "id",
    "label",
    "mbid",
    "release_types",
    "remote_id",
    "sort_name",
    "title",
    "title_key",
    "total_discs",
    "total_tracks",
    "uid",
  ],
  tracks: [
    "album_id",
    "artist_id",
    "bit_depth",
    "bitrate",
    "cache_download_date",
    "cache_pinned",
    "cache_size_bytes",
    "cached_path",
    "channels",
    "codec",
    "credits",
    "disc",
    "duration_ms",
    "genre",
    "id",
    "mbid",
    "mtime",
    "path",
    "remote_id",
    "remote_url",
    "sample_rate",
    "size_bytes",
    "source",
    "title",
    "track_number",
    "uid",
  ],
  local_files: [
    "album",
    "album_added_at",
    "album_artist",
    "album_mbid",
    "album_remote_id",
    "artist",
    "artist_key",
    "artist_remote_id",
    "bit_depth",
    "bitrate",
    "channels",
    "codec",
    "credits",
    "date",
    "disc",
    "disc_total",
    "duration_ms",
    "genre",
    "label",
    "mbid",
    "mtime",
    "original_date",
    "path",
    "release_types",
    "remote_id",
    "remote_url",
    "sample_rate",
    "size_bytes",
    "slot_key",
    "title",
    "track_id",
    "track_number",
  ],
  remote_entries: [
    "album",
    "album_added_at",
    "album_artist",
    "album_mbid",
    "album_remote_id",
    "artist",
    "artist_key",
    "artist_remote_id",
    "bit_depth",
    "bitrate",
    "channels",
    "codec",
    "credits",
    "date",
    "disc",
    "disc_total",
    "duration_ms",
    "genre",
    "label",
    "mbid",
    "mtime",
    "original_date",
    "path",
    "release_types",
    "remote_id",
    "remote_url",
    "sample_rate",
    "size_bytes",
    "slot_key",
    "title",
    "track_id",
    "track_number",
  ],
  track_credits: ["artist_id", "position", "track_id"],
  album_credits: ["album_id", "artist_id", "position"],
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "koan-core-"));
  for (const state of ["live", "copy"]) mkdirSync(join(root, state));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** With metamuse and a bucket named, since koan makes some tables only then. */
const env = {
  KOAN_USERNAME: "someone",
  KOAN_PASSWORD: "made-up-password",
  KOAN_LIBRARY__FOLDERS: '["/music"]',
  KOAN_SERVER__URL: "http://localhost:4000",
  KOAN_METAMUSE__URL: "http://localhost:1",
  KOAN_PICTURES__ENDPOINT: "http://localhost:1",
  KOAN_PICTURES__REGION: "auto",
  KOAN_PICTURES__BUCKET: "made-up",
  KOAN_PICTURES__KEY_ID: "made-up",
  KOAN_PICTURES__SECRET: "made-up",
};

const container = (state: string) => [
  "--network=none",
  `--user=${process.getuid?.()}`,
  ...Object.entries(env).map(([name, value]) => `--env=${name}=${value}`),
  `--volume=${join(root, state)}:/config`,
  `--volume=${join(root, `${state}-music`)}:/music:ro`,
];

const koan = (state: string, ...args: string[]) =>
  docker(
    ["run", "--rm", ...container(state), "--entrypoint=koan", IMAGE, ...args],
    60_000,
  );

/** Runs the server until the scan it starts with has ended. */
const serve = async (state: string) => {
  const id = docker(["run", "-d", ...container(state), IMAGE], 60_000).trim();
  try {
    const deadline = Date.now() + 60_000;
    // koan logs to standard error, and to a file beside its database.
    const log = () => readFileSync(join(root, state, "koan.log"), "utf8");
    const scanned = () => {
      try {
        return log().includes("start-up scan: ");
      } catch {
        return false;
      }
    };
    while (!scanned()) {
      if (Date.now() > deadline) throw new Error("koan did not scan");
      // oxlint-disable-next-line no-await-in-loop
      await setTimeout(250);
    }
    docker(["stop", id], 30_000);
  } finally {
    docker(["rm", "--force", id], 30_000);
  }
};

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
    await serve("live");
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
    open("live", (db) => {
      const names = (sql: string) =>
        db
          .prepare(sql)
          .all()
          .map((row) => String(row.name));
      const known = new Set([
        ...WHOLE,
        ...KOAN_DERIVED,
        ...Object.keys(KOAN_INDEX),
      ]);
      expect(
        names(
          "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'",
        ).filter((name) => !known.has(name)),
        `koan has a new table, which its copy holds whole. If a scan or a fetch fills it
again, add it to KOAN_DERIVED in apps/backup/backup.ts. If not, add it to WHOLE here;
and if it names a track, album or artist without a foreign key, have copyLibrary keep
the rows it names, as for shares`,
      ).toEqual([]);
      for (const table of Object.keys(KOAN_INDEX))
        expect(
          names(`SELECT name FROM pragma_table_info('${table}')`).filter(
            (name) => !INDEX_COLUMNS[table]?.includes(name),
          ),
          `koan's ${table} has a new column, and its copy holds only the rows that
something names. If a scan fills the column, add it to INDEX_COLUMNS here. If a person
does, have copyLibrary in apps/backup/backup.ts keep the rows where it is set first`,
        ).toEqual([]);

      // Reading another server's library, and with covers kept up to an eviction.
      db.exec(`INSERT INTO remote_servers
          (url, username, library_version, library_cursor, gathered_cursor, history_cursor)
          VALUES ('http://other', 'someone', 5, 'a', 'b', 'c');
        INSERT INTO art_evictions (kind, id) VALUES ('album', 900), ('album', 901)`);
      const { seq } = db
        .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'art_evictions'")
        .get() ?? { seq: 0 };
      writeFileSync(join(root, "live", "covers", ".evicted"), String(seq));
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
    // The covers of the server that was, under numbers now given to other albums.
    const covers = join(root, "copy", "covers");
    cpSync(join(root, "live", "covers"), covers, { recursive: true });
    for (let album = 1; album <= 8; album++)
      writeFileSync(join(covers, `album-${album}-300.jpg`), "another album's");
    await serve("copy");
    expect(
      readdirSync(covers).filter(
        (name) =>
          readFileSync(join(covers, name), "utf8") === "another album's",
      ),
    ).toEqual([]);
    open("copy", (db) =>
      expect({
        ...db
          .prepare(
            `SELECT library_version, library_cursor, gathered_cursor, history_cursor
             FROM remote_servers`,
          )
          .get(),
      }).toEqual({
        library_version: null,
        library_cursor: null,
        gathered_cursor: null,
        history_cursor: "c",
      }),
    );
    expect(made("copy")).toEqual(before);
    expect(titles("copy")).toEqual(all);
    // From the search index, for a track the copy held and one it did not.
    expect(koan("copy", "search", "Birch Root 2")).toContain("Birch Root 2");
    expect(koan("copy", "search", "Birch Root 3")).toContain("Birch Root 3");
  }, 180_000);
});
