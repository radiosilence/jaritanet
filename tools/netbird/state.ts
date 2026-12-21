import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  statSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import * as z from "zod";

const digest = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");
const options = { maxBuffer: 128 * 1024 * 1024 };
const legacy = z.object({
  server: z.object({ store: z.object({ encryptionKey: z.string().min(1) }) }),
});

export function validateSnapshot(input: Buffer) {
  const tar = (...args: string[]) =>
    execFileSync("tar", args, { input, ...options, encoding: "utf8" });
  const names = tar("-tzf", "-").trimEnd().split("\n");
  const entries = tar("-tvzf", "-").trimEnd().split("\n");
  if (
    entries.length !== names.length ||
    entries.some((line) => !/^[-d]/.test(line)) ||
    names.some((name) => name.startsWith("/") || name.split("/").includes(".."))
  ) {
    throw new Error("Unsafe archive entry");
  }
  const dir = mkdtempSync(join(tmpdir(), "netbird-"));
  try {
    tar("-xzf", "-", "-C", dir);
    for (const file of ["store.db", "idp.db"]) {
      if (!statSync(join(dir, file)).size)
        throw new Error("Empty NetBird database");
      const db = new DatabaseSync(join(dir, file), { readOnly: true });
      try {
        if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
          throw new Error("Invalid NetBird database");
      } finally {
        db.close();
      }
    }
    const id = join(dir, "store-id");
    if (existsSync(id))
      return z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .parse(readFileSync(id, "utf8").trim());
    const config = legacy.parse(
      JSON.parse(readFileSync(join(dir, "config.yaml"), "utf8")),
    );
    return digest(config.server.store.encryptionKey);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const {
    positionals: [action, gateway, document, ...extra],
    values: { vault },
  } = parseArgs({
    options: { vault: { type: "string", default: "Personal" } },
    allowPositionals: true,
  });
  if (
    !gateway ||
    extra.length ||
    (action !== "backup" && action !== "restore") ||
    (action === "restore") !== Boolean(document)
  ) {
    throw new Error(
      "Usage: mise run netbird:state backup HOST | restore HOST DOCUMENT [--vault Personal]",
    );
  }
  if (
    process.env.OP_SERVICE_ACCOUNT_TOKEN ||
    vault.toUpperCase().startsWith("JARITANET")
  )
    throw new Error("Use a personal 1Password vault outside CI");

  const remote = (command: string, input?: Buffer) =>
    execFileSync(
      "ssh",
      [
        "root@" + gateway,
        "bash -euc '" + command.replaceAll("'", "'\\''") + "'",
      ],
      { ...options, input, stdio: ["pipe", "pipe", "inherit"] },
    );
  const download = (id: string) =>
    execFileSync("op", ["document", "get", id, "--vault", vault], options);
  const prepare = `
    umask 077
    test "$(hostname -s)" = sympathy
    cd /var/lib/jaritanet
    k() { k3s kubectl -n jaritanet "$@"; }
    test "$(k get deploy netbird -o jsonpath='{.spec.replicas}')" = 1
    stage=$(mktemp -d "$PWD"/.netbird.XXXXXXXX)
    trap 'rm -rf "$stage"' EXIT
    config=$(k get deploy netbird -o jsonpath='{.spec.template.spec.volumes[?(@.name=="config")].secret.secretName}')
    k get secret "$config" -o jsonpath='{.data.store-id}' | base64 -d > "$stage/store-id"
    test -s "$stage/store-id"
  `;
  const stop = `
    trap 'k scale deployment/netbird --replicas=1 >&2; rm -rf "$stage"' EXIT
    k scale deployment/netbird --replicas=0 >&2
    for i in {1..120}; do
      pods=$(k get pod -l app=netbird -o name)
      test -n "$pods" || break
      sleep 1
    done
    test -z "$pods"
  `;
  if (document) {
    const snapshot = download(document);
    const id = validateSnapshot(snapshot);
    remote(
      prepare +
        `
      test "$(cat "$stage/store-id")" = "${id}" || { echo "Wrong NetBird store key" >&2; exit 1; }
      cat > "$stage/archive"
      echo "${digest(snapshot)}  $stage/archive" | sha256sum -c - >/dev/null
      mkdir "$stage/data"
      tar -xzf "$stage/archive" --no-same-owner --exclude=store-id --exclude=config.yaml -C "$stage/data"
    ` +
        stop +
        `
      previous=$(mktemp -d netbird.previous.XXXXXXXX)
      mv netbird "$previous/data"
      if ! mv "$stage/data" netbird; then mv "$previous/data" netbird; exit 1; fi
      echo "Previous state preserved under $PWD/$previous/data" >&2
    `,
      snapshot,
    );
  } else {
    execFileSync("op", ["vault", "get", vault, "--format", "json"]);
    const snapshot = remote(
      prepare + stop + 'tar -czf - -C netbird . -C "$stage" store-id',
    );
    validateSnapshot(snapshot);
    const item = execFileSync(
      "op",
      [
        "document",
        "create",
        "-",
        "--title",
        "NetBird " + new Date().toISOString(),
        "--vault",
        vault,
        "--file-name",
        "netbird.tar.gz",
        "--format",
        "json",
      ],
      { input: snapshot, encoding: "utf8" },
    );
    const { id } = z.object({ id: z.string().min(1) }).parse(JSON.parse(item));
    if (!download(id).equals(snapshot))
      throw new Error("1Password backup verification failed");
    process.stdout.write(`Verified document ${id}\n`);
  }
  remote(
    "k3s kubectl -n jaritanet rollout status deployment/netbird --timeout=180s >&2",
  );
}
