import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { options, validateSnapshot } from "../../apps/backup/backup.ts";
import { sshHostKeyOptions } from "../../packages/infra/src/host-keys.ts";

const usage =
  "Usage: mise run netbird:state backup HOST | check OBJECT | restore HOST OBJECT";
const [action, ...args] = process.argv.slice(2);
if (args.length !== { backup: 1, check: 1, restore: 2 }[action ?? ""])
  throw new Error(usage);
const host = action === "check" ? "" : args[0];
const object = action === "backup" ? undefined : args.at(-1);
if (process.env.OP_SERVICE_ACCOUNT_TOKEN)
  throw new Error("Use your personal 1Password session");

const remote = (command: string, input?: Buffer) =>
  execFileSync(
    "ssh",
    [
      // NetBird's server runs on the gateway, by whatever address HOST gives.
      ...sshHostKeyOptions("sympathy"),
      "root@" + host,
      "bash -euc '" + command.replaceAll("'", "'\\''") + "'",
    ],
    { ...options, input, stdio: ["pipe", "inherit", "inherit"] },
  );

/** An object in the backup bucket, or the id of a 1Password document. */
function download(name: string) {
  if (!name.endsWith(".age"))
    return execFileSync(
      "op",
      ["document", "get", name, "--vault", "Personal"],
      options,
    );
  const dir = mkdtempSync(join(tmpdir(), "netbird-"));
  try {
    const file = join(dir, "snapshot.age");
    const get = ["r2", "objects", "get", name, "--bucket-name"];
    writeFileSync(
      file,
      execFileSync("cf", [...get, "jaritanet-backups"], options),
    );
    const key = "op://Personal/jaritanet backup key/password";
    return execFileSync("age", ["-d", "-i", "-", file], {
      ...options,
      input: execFileSync("op", ["read", key]),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (!object) {
  remote(`
    k() { k3s kubectl -n jaritanet "$@"; }
    job=netbird-backup-$(date +%s)
    k create job --from=cronjob/netbird-backup "$job"
    k wait --for=condition=complete --timeout=300s "job/$job" || failed=1
    k logs "job/$job"
    test -z "\${failed:-}"
  `);
} else {
  const snapshot = download(object);
  const id = validateSnapshot(snapshot);
  console.log(`${object} is intact. Its store key is ${id.slice(0, 12)}…`);
  if (action === "restore")
    remote(
      `
    umask 077
    test "$(hostname -s)" = sympathy
    cd /var/lib/jaritanet
    k() { k3s kubectl -n jaritanet "$@"; }
    test "$(k get deploy netbird -o jsonpath='{.spec.replicas}')" = 1
    stage=$(mktemp -d "$PWD"/.netbird.XXXXXXXX)
    trap 'rm -rf "$stage"' EXIT
    config=$(k get deploy netbird -o jsonpath='{.spec.template.spec.volumes[?(@.name=="config")].secret.secretName}')
    test "$(k get secret "$config" -o jsonpath='{.data.store-id}' | base64 -d)" = "${id}" || { echo "Wrong NetBird store key" >&2; exit 1; }
    cat > "$stage/archive"
    echo "${createHash("sha256").update(snapshot).digest("hex")}  $stage/archive" | sha256sum -c - >/dev/null
    mkdir "$stage/data"
    tar -xzf "$stage/archive" --no-same-owner --exclude=store-id -C "$stage/data"
    trap 'k scale deployment/netbird --replicas=1 >&2; rm -rf "$stage"' EXIT
    k scale deployment/netbird --replicas=0 >&2
    for i in {1..120}; do
      pods=$(k get pod -l app=netbird -o name)
      test -n "$pods" || break
      sleep 1
    done
    test -z "$pods"
    # A copy has no geolocation databases. With these the server starts without
    # downloading them, which it otherwise has to.
    if ! ls "$stage"/data/GeoLite2-City_* >/dev/null 2>&1; then
      find netbird -maxdepth 1 "(" -name "GeoLite2-City_*.mmdb" -o -name "geonames_*.db" ")" -exec cp -p {} "$stage/data/" ";"
    fi
    previous=$(mktemp -d netbird.previous.XXXXXXXX)
    mv netbird "$previous/data"
    if ! mv "$stage/data" netbird; then mv "$previous/data" netbird; exit 1; fi
    echo "Previous state preserved under $PWD/$previous/data" >&2
    k scale deployment/netbird --replicas=1 >&2
    k rollout status deployment/netbird --timeout=180s >&2
  `,
      snapshot,
    );
}
