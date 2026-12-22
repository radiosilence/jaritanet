/** S3 through curl, since the image holds Node and no packages. */
import { execFileSync } from "node:child_process";

export type Bucket = {
  url: string;
  region: string;
  keyId: string;
  secret: string;
};

/**
 * When every transfer stops, however far it is: a quarter of an hour before the
 * Job is killed, so a failure is still reported.
 */
const DEADLINE = Date.now() + 45 * 60 * 1000;

/** The milliseconds left, as a timeout. */
export function remaining() {
  const left = DEADLINE - Date.now();
  if (left <= 0) throw new Error("Out of time");
  return left;
}

/** Options go on stdin, since other processes can read arguments. */
const curl = (bucket: Bucket, path: string, ...options: string[]) =>
  execFileSync("curl", ["-fsS", "--config", "-"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: remaining(),
    input: [
      `url = "${bucket.url}${path}"`,
      `user = "${bucket.keyId}:${bucket.secret}"`,
      `aws-sigv4 = "aws:amz:${bucket.region}:s3"`,
      "retry = 3",
      // A transfer that stalls is tried again. A slow one is left to finish.
      "connect-timeout = 30",
      "speed-limit = 1000",
      "speed-time = 60",
      ...options,
    ].join("\n"),
  });

export const get = (bucket: Bucket, key: string, file: string) =>
  curl(bucket, `/${key}`, `output = "${file}"`);

/** Uploads `file`, unless there is something at `key` already. */
export const put = (bucket: Bucket, key: string, file: string) =>
  curl(
    bucket,
    `/${key}`,
    `upload-file = "${file}"`,
    'header = "If-None-Match: *"',
  );

/** Every object under `prefix`. */
export function list(bucket: Bucket, prefix: string) {
  const objects: { key: string; size: number }[] = [];
  let token: string | undefined;
  do {
    const from = token
      ? `continuation-token=${encodeURIComponent(token)}&`
      : "";
    const page = curl(
      bucket,
      `?${from}list-type=2&prefix=${encodeURIComponent(prefix)}`,
    );
    for (const [object] of page.matchAll(/<Contents>.*?<\/Contents>/gs)) {
      const key = /<Key>([^<]+)</.exec(object)?.[1];
      const size = /<Size>(\d+)</.exec(object)?.[1];
      if (!key || !size) throw new Error(`Unreadable listing of ${prefix}`);
      objects.push({ key, size: Number(size) });
    }
    token = /<NextContinuationToken>([^<]+)</.exec(page)?.[1];
  } while (token);
  return objects;
}
