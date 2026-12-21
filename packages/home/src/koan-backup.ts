import * as k8s from "@pulumi/kubernetes";
import type * as pulumi from "@pulumi/pulumi";
import type * as z from "zod";
import { KoanBackupConfSchema } from "./koan-backup.schemas.ts";
import { VERSIONS } from "./versions.ts";

const IMAGE = `ghcr.io/radiosilence/jaritanet-koan-backup:${VERSIONS.koanBackup}`;
const PORT = 8080;
const OUTBOX = "koan-backup-outbox";

/**
 * Writes one encrypted archive of what koan cannot rebuild, then `latest`,
 * which names it and its checksum.
 *
 * The database is copied with `VACUUM INTO`: a file copy of a live WAL database
 * can hold half a transaction. The archive is unpacked and compared before it
 * is encrypted, because nothing after that point can look inside it. Only the
 * last two stay here, since this is the machine they are a copy of.
 */
export const packScript = (recipient: string) => `set -euo pipefail
umask 077
mkdir /work/state /work/check
cp -R /state/auth /state/config.local.toml /work/state/
sqlite3 -bail -cmd '.timeout 60000' 'file:/state/koan.db?mode=ro' "VACUUM INTO '/work/state/koan.db'"
tar -cz -C /work/state -f /work/state.tar.gz koan.db auth config.local.toml
tar -xz -C /work/check -f /work/state.tar.gz
diff -r /work/state /work/check
[ "$(sqlite3 /work/check/koan.db 'PRAGMA integrity_check')" = ok ]
name=$(date -u +%Y-%m-%dT%H%M%SZ).tar.gz.age
rm -f /outbox/*.part
age -r ${recipient} -o "/outbox/$name.part" /work/state.tar.gz
mv "/outbox/$name.part" "/outbox/$name"
sum=$(sha256sum "/outbox/$name" | cut -d' ' -f1)
printf '%s %s\\n' "$name" "$sum" > /outbox/latest.part
mv /outbox/latest.part /outbox/latest
ls -1 /outbox | grep '\\.age$' | sort | head -n -2 | while read -r old; do rm -f "/outbox/$old"; done
echo "wrote $name"
`;

/**
 * Fetches the newest archive, then drops all but the newest `keep` and the
 * first of each of the last `keepMonthly` months.
 *
 * Archives are named by when they arrived here. What koan's node calls them is
 * not trusted: names it chose would decide which copies are pruned. The monthly
 * copies are there because this end cannot tell a good archive from junk, so
 * the nightly ones hold nothing good once that has gone unnoticed for `keep`
 * nights.
 *
 * The archive already held means the other half has stopped, so it is a
 * failure. Failures go to Telegram, and so does each Monday's success: without
 * that, a job that never runs looks the same as one that works.
 */
export const fetchScript = (
  keep: number,
  keepMonthly: number,
) => `set -euo pipefail
umask 077
notify() {
  [ -n "\${TELEGRAM_BOT_TOKEN:-}" ] || return 0
  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\\n' "$TELEGRAM_BOT_TOKEN" |
    curl -sS -o /dev/null -K - --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" --data-urlencode "text=$1" ||
    echo "telegram notification failed" >&2
}
fail() { echo "$1" >&2; notify "koan backup failed: $1"; exit 1; }
get() { curl -fsS --max-filesize 2147483648 --retry 5 --retry-connrefused --retry-delay 20 "http://${OUTBOX}:${PORT}/$1"; }
held() { ls -1 | grep '^koan-.*\\.age$' | sort; }
cd /backups
rm -f ./*.part
latest=$(get latest) || fail "nothing could be read from the outbox"
theirs=\${latest%% *}
sum=\${latest##* }
printf '%s' "$theirs" | grep -qE '^[0-9TZ-]+\\.tar\\.gz\\.age$' || fail "the outbox named an unexpected file"
[ "$sum" != "$(cat last-sum 2>/dev/null)" ] || fail "no new archive since the last run"
get "$theirs" > new.part || fail "$theirs did not download"
printf '%s  new.part\\n' "$sum" | sha256sum -c - >/dev/null 2>&1 || fail "$theirs arrived damaged"
[ "$(head -c 21 new.part)" = age-encryption.org/v1 ] || fail "$theirs is not encrypted"
name=koan-$(date -u +%Y-%m-%dT%H%M%SZ).tar.gz.age
mv new.part "$name"
printf '%s\\n' "$sum" > last-sum
wanted=$(held | tail -n ${keep}; held | awk '!seen[substr($0, 6, 7)]++' | tail -n ${keepMonthly})
held | while read -r old; do
  printf '%s\\n' "$wanted" | grep -qxF "$old" || rm -f "./$old"
done
count=$(held | wc -l)
echo "stored $name; $count held"
[ "$(date -u +%u)" != 1 ] || notify "koan backup is running: $count copies held, the newest $name"
`;

/**
 * A nightly copy of koan's irreplaceable state on another machine.
 *
 * The node koan runs on encrypts to a public key and leaves the archive in an
 * outbox; the other node fetches it. Pulled rather than pushed, so nothing on
 * koan's node can delete the older copies, and encrypted to a key neither node
 * holds, so neither can read them. The outbox serves only ciphertext, and only
 * to the fetching pod.
 */
export function createKoanBackup(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  args: z.input<typeof KoanBackupConfSchema>,
  telegram?: { botToken: pulumi.Input<string>; chatId: string },
) {
  const conf = KoanBackupConfSchema.parse(args);
  const opts = { provider };
  const on = (node: string) => ({ "kubernetes.io/hostname": node });
  const unprivileged = {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] },
  };
  const owner = {
    runAsUser: 1000,
    runAsGroup: 1000,
    runAsNonRoot: true,
    ...unprivileged,
  };
  const resources = {
    requests: { cpu: "10m", memory: "32Mi" },
    limits: { memory: "512Mi" },
  };
  /** Gives a directory the kubelet made to uid 1000, the one thing done as root. */
  const own = (volume: string, mountPath: string) => ({
    name: "own",
    image: IMAGE,
    command: ["chown", "1000:1000", mountPath],
    resources,
    securityContext: {
      ...unprivileged,
      runAsUser: 0,
      capabilities: { drop: ["ALL"], add: ["CHOWN"] },
    },
    volumeMounts: [{ name: volume, mountPath }],
  });
  const outbox = {
    name: "outbox",
    hostPath: { path: conf.outbox, type: "DirectoryOrCreate" },
  };

  const cronJob = (
    name: string,
    schedule: string,
    spec: pulumi.Input<k8s.types.input.core.v1.PodSpec>,
  ) =>
    new k8s.batch.v1.CronJob(
      name,
      {
        metadata: { name, namespace },
        spec: {
          schedule,
          timeZone: conf.timeZone,
          concurrencyPolicy: "Forbid",
          startingDeadlineSeconds: 3600,
          jobTemplate: {
            spec: {
              backoffLimit: 0,
              activeDeadlineSeconds: 3600,
              template: { metadata: { labels: { app: name } }, spec },
            },
          },
        },
      },
      opts,
    );

  cronJob("koan-backup-pack", conf.packSchedule, {
    restartPolicy: "Never",
    automountServiceAccountToken: false,
    nodeSelector: on(conf.koanNode),
    initContainers: [own("outbox", "/outbox")],
    containers: [
      {
        name: "pack",
        image: IMAGE,
        command: ["sh", "-c", packScript(conf.recipient)],
        resources,
        securityContext: owner,
        volumeMounts: [
          { name: "work", mountPath: "/work" },
          { name: "outbox", mountPath: "/outbox" },
          // Writable because a reader of a WAL database takes its locks in the
          // `-shm` file beside it.
          { name: "state", mountPath: "/state" },
        ],
      },
    ],
    volumes: [
      { name: "work", emptyDir: {} },
      outbox,
      { name: "state", hostPath: { path: conf.state, type: "Directory" } },
    ],
  });

  const outboxLabels = { app: OUTBOX };
  new k8s.apps.v1.Deployment(
    OUTBOX,
    {
      metadata: { name: OUTBOX, namespace },
      spec: {
        replicas: 1,
        selector: { matchLabels: outboxLabels },
        template: {
          metadata: { labels: outboxLabels },
          spec: {
            automountServiceAccountToken: false,
            nodeSelector: on(conf.koanNode),
            containers: [
              {
                name: "httpd",
                image: IMAGE,
                command: ["httpd", "-f", "-p", String(PORT), "-h", "/outbox"],
                ports: [{ containerPort: PORT }],
                resources: {
                  requests: { cpu: "5m", memory: "8Mi" },
                  limits: { memory: "64Mi" },
                },
                securityContext: owner,
                volumeMounts: [
                  { name: "outbox", mountPath: "/outbox", readOnly: true },
                ],
              },
            ],
            volumes: [outbox],
          },
        },
      },
    },
    opts,
  );
  new k8s.core.v1.Service(
    OUTBOX,
    {
      metadata: { name: OUTBOX, namespace },
      spec: { selector: outboxLabels, ports: [{ port: PORT }] },
    },
    opts,
  );

  const secret =
    telegram &&
    new k8s.core.v1.Secret(
      "koan-backup-telegram",
      {
        metadata: { name: "koan-backup-telegram", namespace },
        stringData: {
          TELEGRAM_BOT_TOKEN: telegram.botToken,
          TELEGRAM_CHAT_ID: telegram.chatId,
        },
      },
      opts,
    );
  cronJob("koan-backup-fetch", conf.fetchSchedule, {
    restartPolicy: "Never",
    automountServiceAccountToken: false,
    nodeSelector: on(conf.backupNode),
    initContainers: [own("backups", "/backups")],
    containers: [
      {
        name: "fetch",
        image: IMAGE,
        command: ["sh", "-c", fetchScript(conf.keep, conf.keepMonthly)],
        envFrom: secret
          ? [{ secretRef: { name: secret.metadata.name } }]
          : undefined,
        resources,
        securityContext: owner,
        volumeMounts: [{ name: "backups", mountPath: "/backups" }],
      },
    ],
    volumes: [
      {
        name: "backups",
        hostPath: { path: conf.backups, type: "DirectoryOrCreate" },
      },
    ],
  });

  type Policy = k8s.types.input.networking.v1.NetworkPolicySpec;
  const policy = (app: string, spec: Pick<Policy, "ingress" | "egress">) =>
    new k8s.networking.v1.NetworkPolicy(
      app,
      {
        metadata: { name: app, namespace },
        spec: {
          podSelector: { matchLabels: { app } },
          policyTypes: ["Ingress", "Egress"],
          ...spec,
        },
      },
      opts,
    );
  // It reads everything secret, so it can reach nothing.
  policy("koan-backup-pack", {});
  policy(OUTBOX, {
    ingress: [
      {
        from: [{ podSelector: { matchLabels: { app: "koan-backup-fetch" } } }],
        ports: [{ port: PORT }],
      },
    ],
  });
  policy("koan-backup-fetch", {
    egress: [
      // Names, and Telegram.
      {
        to: [
          {
            namespaceSelector: {
              matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
            },
          },
        ],
        ports: [
          { protocol: "UDP", port: 53 },
          { protocol: "TCP", port: 53 },
        ],
      },
      {
        to: [
          {
            ipBlock: {
              cidr: "0.0.0.0/0",
              except: [
                "10.0.0.0/8",
                "172.16.0.0/12",
                "192.168.0.0/16",
                "169.254.0.0/16",
                "100.64.0.0/10",
              ],
            },
          },
        ],
        ports: [{ protocol: "TCP", port: 443 }],
      },
      {
        to: [{ podSelector: { matchLabels: outboxLabels } }],
        ports: [{ port: PORT }],
      },
    ],
  });
}
