import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { setupOwner } from "./netbird.ts";

const run = (before: string, after = "false") =>
  spawnSync(
    "sh",
    [
      "-ec",
      `
curl() {
  case "$*" in
    *"/api/setup"*) statusValue="$afterSetup"; echo created >&2; return 0 ;;
    *"/api/instance"*) echo "{\\"setup_required\\": $statusValue}" ;;
    *) exit 1 ;;
  esac
}
afterSetup="$2"
statusValue="$1"
${setupOwner}
`,
      "setup",
      before,
      after,
    ],
    { encoding: "utf8" },
  );

it("creates the owner only on an empty instance", () => {
  expect(run("true")).toMatchObject({ status: 0, stderr: "created\n" });
  expect(run("false")).toMatchObject({ status: 0, stderr: "" });
});

it("stays unavailable on ambiguous or incomplete setup", () => {
  expect(run("null").status).not.toBe(0);
  expect(run("true", "true").status).not.toBe(0);
});
