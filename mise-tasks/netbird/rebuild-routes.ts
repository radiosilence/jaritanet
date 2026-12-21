#!/usr/bin/env node
//MISE description="Preview NetBird cluster routes or reconcile with --apply (#2055)"
import { execFileSync } from "node:child_process";
import { reconcile } from "../../packages/infra/src/routes/routes.ts";

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--apply"))
    throw new Error("Expected no arguments or --apply");
  let token = process.env.NB_PAT;
  if (!token && process.stdin.isTTY) {
    process.stderr.write(
      "Create a personal access token under User settings at https://bird.blit.cc\n",
    );
    token = execFileSync(
      "bash",
      [
        "-c",
        'read -rsp "NetBird personal access token: " pat && printf %s "$pat"',
      ],
      {
        encoding: "utf8",
        stdio: ["inherit", "pipe", "inherit"],
      },
    );
    process.stderr.write("\n");
  }
  delete process.env.NB_PAT;
  if (!token) throw new Error("Missing NB_PAT");
  const nodes = JSON.parse(
    execFileSync(
      "kubectl",
      ["--context", "jaritanet", "get", "nodes", "-o", "json"],
      { encoding: "utf8" },
    ),
  ).items;
  await reconcile(nodes, token, args.length ? "recover" : "preview");
}
