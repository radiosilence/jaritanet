import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { ownerGuard } from "./netbird.ts";

it("keeps first-owner setup private while allowing setup keys", () => {
  const denied = (path: string) =>
    [...ownerGuard.matchAll(/!(PathPrefix|Path)\(`([^`]+)`\)/g)].some(
      ([, kind, value]) =>
        value && (kind === "Path" ? path === value : path.startsWith(value)),
    );
  expect(denied("/api/setup")).toBe(true);
  expect(denied("/api/setup/")).toBe(true);
  expect(denied("/api/setup-keys")).toBe(false);
  expect(denied("/api/setup-keys/42")).toBe(false);
});

it("checks first boot, restarts and restored keys", () => {
  execFileSync("python3", ["-B", "netbird_test.py"], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
  });
});
