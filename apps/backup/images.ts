/**
 * dïther's images, copied one by one from its bucket. A copy cannot be overwritten
 * for 30 days and is gone after 35, so each image is copied once and then again
 * under a new date in between. An image deleted from dïther leaves the backups when
 * its last copy expires.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Bucket, get, list, put } from "./s3.ts";

const PREFIX = "dither-images/";
const DAY = 24 * 3600 * 1000;
const RENEW_AFTER = 30 * DAY;
/** When to start no more: an image takes at most 36 minutes and the Job has 60. */
const TIME = 20 * 60 * 1000;

/**
 * Originals, thumbnails, display copies, link previews and TIFFs as they were
 * uploaded. dïther has no way to make the smaller ones again. The rest of its
 * bucket is uploads in progress and copies of the database.
 */
const KINDS = ["o/", "t/", "d/", "p/", "tiff/"];

const date = (time: number) =>
  new Date(time).toISOString().slice(0, 10).replaceAll("-", "");

/** The images with no copy from the last 30 days, given the copies' keys. */
export function due(images: string[], copies: string[], now: number) {
  const since = date(now - RENEW_AFTER);
  const fresh = new Set(
    copies
      .map((key) => key.slice(PREFIX.length, -".age".length))
      .filter((key) => key.slice(0, since.length) > since)
      .map((key) => key.slice(since.length + 1)),
  );
  return images.filter((image) => !fresh.has(image));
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
 * Copies what is due, then throws if anything failed, ran out of time or is
 * missing. One bad image does not keep the others from being copied, and the next
 * run goes on from where this one stopped.
 */
export function copyImages(
  database: string,
  from: Bucket,
  to: Bucket,
  recipient: string,
  work: string,
) {
  const start = Date.now();
  const images = KINDS.flatMap((kind) => list(from, kind));
  const waiting = due(images, list(to, PREFIX), start);
  const plain = join(work, "image");
  const sealed = join(work, "image.age");
  const failures: unknown[] = [];
  let copied = 0;
  for (const image of waiting) {
    if (Date.now() - start > TIME) break;
    try {
      get(from, image, plain);
      execFileSync("age", ["-r", recipient, "-o", sealed, plain]);
      put(to, `${PREFIX}${date(start)}/${image}.age`, sealed);
      copied++;
    } catch (error) {
      failures.push(error);
    }
  }
  console.log(`Copied ${copied} of ${images.length} image files`);
  if (failures.length)
    throw new Error(`${failures.length} images not copied: ${failures[0]}`);
  if (copied < waiting.length)
    throw new Error(`No time for ${waiting.length - copied} images`);
  const lost = missing(database, images);
  if (lost.length)
    throw new Error(`${lost.length} images are not in dither's bucket`);
}
