/** S3 through curl, since the image holds Node and no packages. */
import { execFileSync } from "node:child_process";

export type Bucket = {
  url: string;
  region: string;
  keyId: string;
  secret: string;
};

/**
 * Options go on stdin, since other processes can read arguments. Ten minutes is
 * enough for dïther's largest video, 1 GB, from a home connection. With its
 * retries a transfer ends within 18.
 */
const curl = (bucket: Bucket, path: string, ...options: string[]) =>
  execFileSync("curl", ["-fsS", "--config", "-"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    input: [
      `url = "${bucket.url}${path}"`,
      `user = "${bucket.keyId}:${bucket.secret}"`,
      `aws-sigv4 = "aws:amz:${bucket.region}:s3"`,
      "retry = 3",
      "retry-max-time = 480",
      "max-time = 600",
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

/** Every key under `prefix`. */
export function list(bucket: Bucket, prefix: string) {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const from = token
      ? `continuation-token=${encodeURIComponent(token)}&`
      : "";
    const page = curl(
      bucket,
      `?${from}list-type=2&prefix=${encodeURIComponent(prefix)}`,
    );
    for (const [, key] of page.matchAll(/<Key>([^<]+)<\/Key>/g))
      if (key) keys.push(key);
    token = /<NextContinuationToken>([^<]+)</.exec(page)?.[1];
  } while (token);
  return keys;
}
