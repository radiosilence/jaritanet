/**
 * dïther's images, copied one by one from its bucket. A copy cannot be overwritten
 * for 30 days and is gone after 35, so each image is copied once and then again
 * under a new date in between. An image deleted from dïther leaves the backups when
 * its last copy expires.
 */
import { execFileSync } from "node:child_process";
import { rmSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Bucket, get, list, put, remaining } from "./s3.ts";

const PREFIX = "dither-images/";
const DAY = 24 * 3600 * 1000;
const RENEW_AFTER = 30 * DAY;
/**
 * R2 takes 5 GB in one upload. The Job's scratch space holds two files of this
 * size, the image and its encrypted copy.
 */
const LARGEST = 4.9e9;

/**
 * The part of the disk to leave free. The scratch space is on the node's own, and
 * the kubelet evicts pods when less than a tenth of it is.
 */
const SPARE = 0.12;

function fits(size: number, directory: string) {
  const { bavail, blocks, bsize } = statfsSync(directory);
  return bavail * bsize - 2 * size > SPARE * blocks * bsize;
}

/**
 * Originals, thumbnails, display copies, link previews and TIFFs as they were
 * uploaded. dïther has no way to make the smaller ones again. The rest of its
 * bucket is uploads in progress and copies of the database.
 */
const KINDS = ["o/", "t/", "d/", "p/", "tiff/"];

const date = (time: number) =>
  new Date(time).toISOString().slice(0, 10).replaceAll("-", "");

/**
 * The images with no copy from the last 30 days, given the copies' keys. Smallest
 * first, so that large ones which fail every night cannot use up the time of the
 * others.
 */
export function due(
  images: { key: string; size: number }[],
  copies: string[],
  now: number,
) {
  const since = date(now - RENEW_AFTER);
  const fresh = new Set(
    copies
      .map((key) => key.slice(PREFIX.length, -".age".length))
      .filter((key) => key.slice(0, since.length) > since)
      .map((key) => key.slice(since.length + 1)),
  );
  return images
    .filter(({ key }) => !fresh.has(key))
    .toSorted((a, b) => a.size - b.size);
}

/** The images the database names whose originals are not among `images`. */
export function missing(database: string, images: string[]) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const held = new Set(images);
    return db
      .prepare("SELECT id FROM images WHERE state = 'ready'")
      .all()
      .map(({ id }) => String(id))
      .filter((id) => !held.has(`o/${id.slice(0, 2)}/${id}`));
  } finally {
    db.close();
  }
}

/**
 * Copies what is due, then throws if anything was not copied or is missing. One bad
 * image does not keep the others from being copied, and the next run goes on from
 * where this one stopped.
 */
export function copyImages(
  database: string,
  from: Bucket,
  to: Bucket,
  recipient: string,
  work: string,
) {
  const now = Date.now();
  const images = KINDS.flatMap((kind) => list(from, kind));
  const copies = list(to, PREFIX).map(({ key }) => key);
  const waiting = due(images, copies, now);
  const plain = join(work, "image");
  const sealed = join(work, "image.age");
  const failures: unknown[] = [];
  for (const { key, size } of waiting) {
    try {
      if (size > LARGEST) throw new Error(`${key} is too large to copy`);
      if (!fits(size, work)) throw new Error(`No room on the disk for ${key}`);
      get(from, key, plain);
      execFileSync("age", ["-r", recipient, "-o", sealed, plain], {
        timeout: remaining(),
      });
      put(to, `${PREFIX}${date(now)}/${key}.age`, sealed);
    } catch (error) {
      failures.push(error);
    } finally {
      rmSync(plain, { force: true });
      rmSync(sealed, { force: true });
    }
  }
  console.log(
    `Copied ${waiting.length - failures.length} of ${images.length} image files`,
  );
  if (failures.length)
    throw new Error(`${failures.length} images not copied: ${failures[0]}`);
  const lost = missing(
    database,
    images.map(({ key }) => key),
  );
  if (lost.length)
    throw new Error(`${lost.length} images are not in dither's bucket`);
}
