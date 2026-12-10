#!/usr/bin/env -S node --experimental-strip-types --no-warnings
//MISE description="Set a field of the stack's 1Password item from stdin: secrets.<name>, or env.<VARIABLE>"
//MISE depends=["setup"]
//MISE raw=true
/**
 * Sets one field of the `pulumi` item in the JARITANET vault, where every
 * secret the stack uses is kept: `secrets.<name>` for a key in
 * `packages/infra/src/secrets.ts`, `env.<VARIABLE>` for a variable a provider
 * reads itself. A field removed in the 1Password app is unset.
 *
 * The value comes from stdin, so it appears in no argument list and no shell
 * history: pipe it in, or type it and end with Ctrl-D. One trailing newline is
 * dropped. Run it signed in to 1Password as yourself; the service account CI
 * uses can only read.
 */
import { execFileSync } from "node:child_process";
import { text } from "node:stream/consumers";
import { writeFields } from "../scripts/onepassword.ts";

/** Both sections' labels become identifiers: a variable's name, or a key. */
const match = /^(env|secrets)\.([A-Za-z_]\w*)$/.exec(process.argv[2] ?? "");
if (match === null) {
  throw new Error(
    "usage: mise run secret secrets.<name> | env.<VARIABLE>, with the value on stdin",
  );
}
const [path, section, label] = match;
if (process.env.OP_SERVICE_ACCOUNT_TOKEN) {
  throw new Error(
    "OP_SERVICE_ACCOUNT_TOKEN is set: run this signed in to 1Password as yourself",
  );
}

// Typed input is hidden. The read is asynchronous so that Ctrl-C can still
// reach the handler that turns echo back on.
const tty = process.stdin.isTTY;
const echo = (on: boolean) =>
  execFileSync("stty", [on ? "echo" : "-echo"], { stdio: "inherit" });
if (tty) {
  console.error(`${path}, then Ctrl-D:`);
  echo(false);
  process.once("SIGINT", () => {
    echo(true);
    process.exit(130);
  });
}
let value: string;
try {
  value = (await text(process.stdin)).replace(/\r?\n$/, "");
} finally {
  if (tty) echo(true);
}
if (value === "") {
  throw new Error(
    `no value for ${path}: remove a field in the 1Password app instead`,
  );
}

writeFields("pulumi", { [section]: { [label]: value } });
console.error(`→ set ${path}`);
