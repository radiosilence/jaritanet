import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { KoanBackupConfSchema } from "./koan-backup.schemas.ts";
import { fetchScript, packScript, PREPARE_SCRIPT } from "./koan-backup.ts";

const recipient = `age1${"q".repeat(58)}`;
const nodes = { koanNode: "a", state: "/var/lib/koan", backupNode: "b" };

describe("koan backup", () => {
  it("writes scripts a shell can parse", () => {
    for (const script of [
      PREPARE_SCRIPT,
      packScript(recipient),
      fetchScript(14),
    ]) {
      execFileSync("sh", ["-n"], { input: script });
    }
  });

  it("refuses a private key where the public one goes", () => {
    const parse = (r: string) =>
      KoanBackupConfSchema.safeParse({ ...nodes, recipient: r }).success;
    expect(parse(recipient)).toBe(true);
    expect(parse(`AGE-SECRET-KEY-1${"Q".repeat(58)}`)).toBe(false);
  });
});
