import * as k8s from "@pulumi/kubernetes";
import type * as pulumi from "@pulumi/pulumi";
import type * as z from "zod";
import { KoanBackupConfSchema } from "./koan-backup.schemas.ts";

const PORT = 8080;
const OUTBOX = "koan-backup-outbox";

/**
 * Installs sqlite and age into a volume the next container reads, and hands it
 * the outbox. Apart from that container because installing needs root, and root
 * need not see koan's state.
 */
export const PREPARE_SCRIPT = `set -eu
mkdir -p /tools/etc/apk
cp -r /etc/apk/keys /etc/apk/repositories /tools/etc/apk/
apk add -q --no-cache --initdb --root /tools age sqlite
chown 1000:1000 /outbox /work
`;

/**
 * Writes one encrypted archive of what koan cannot rebuild, then `latest`,
 * which names it and its checksum.
 *
 * The database is copied with `VACUUM INTO`: a file copy of a live WAL database
 * can hold half a transaction. Only the last two archives stay here, since this
 * is the machine they are a copy of.
 */
export const packScript = (recipient: string) => `set -euo pipefail
umask 077
export PATH=/tools/usr/bin:$PATH LD_LIBRARY_PATH=/tools/usr/lib:/tools/lib
sqlite3 -bail -cmd '.timeout 60000' 'file:/state/koan.db?mode=ro' "VACUUM INTO '/work/koan.db'"
[ "$(sqlite3 /work/koan.db 'PRAGMA integrity_check')" = ok ]
name=koan-$(date -u +%Y-%m-%dT%H%M%SZ).tar.gz.age
rm -f /outbox/*.part
tar -cz -C /work koan.db -C /state auth config.local.toml | age -r ${recipient} > "/outbox/$name.part"
mv "/outbox/$name.part" "/outbox/$name"
sum=$(sha256sum "/outbox/$name" | cut -d' ' -f1)
printf '%s %s\\n' "$name" "$sum" > /outbox/latest.part
mv /outbox/latest.part /outbox/latest
ls -1 /outbox | grep '^koan-.*\\.age$' | sort | head -n -2 | while read -r old; do rm -f "/outbox/$old"; done
echo "wrote $name"
`;

/**
 * Fetches the newest archive and drops all but the newest `keep`, which are
 * deleted only once a new one has arrived whole.
 *
 * An archive already held means the other half has stopped, so it is a failure.
 * Failures go to Telegram, and so does the first success of each week: without
 * that, a job that never runs looks the same as one that works.
 */
export const fetchScript = (keep: number) => `set -euo pipefail
umask 077
notify() {
  [ -n "\${TELEGRAM_BOT_TOKEN:-}" ] || return 0
  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\\n' "$TELEGRAM_BOT_TOKEN" |
    curl -sS -o /dev/null -K - --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" --data-urlencode "text=$1" ||
    echo "telegram notification failed" >&2
}
fail() { echo "$1" >&2; notify "koan backup failed: $1"; exit 1; }
get() { curl -fsS --retry 5 --retry-connrefused --retry-delay 20 "http://${OUTBOX}:${PORT}/$1"; }
cd /backups
rm -f ./*.part
latest=$(get latest) || fail "nothing could be read from the outbox"
name=\${latest%% *}
sum=\${latest##* }
printf '%s' "$name" | grep -qE '^koan-[0-9TZ-]+\\.tar\\.gz\\.age$' || fail "the outbox named an unexpected file"
[ ! -e "$name" ] || fail "no new archive since $name"
get "$name" > "$name.part" || fail "$name did not download"
printf '%s  %s\\n' "$sum" "$name.part" | sha256sum -c - >/dev/null 2>&1 || fail "$name arrived damaged"
[ "$(head -c 21 "$name.part")" = age-encryption.org/v1 ] || fail "$name is not encrypted"
mv "$name.part" "$name"
ls -1 | grep '^koan-.*\\.age$' | sort | head -n -${keep} | while read -r old; do rm -f "./$old"; done
count=$(ls -1 | grep -c '^koan-.*\\.age$')
echo "stored $name; $count held"
[ "$(date -u +%u)" != 1 ] || notify "koan backup is running: $count copies held, the newest $name"
`;

/**
 * A nightly copy of koan's irreplaceable state on another machine.
 *
 * The node koan runs on encrypts to a public key and leaves the archive in an
 * outbox; the other node fetches it. Pulled rather than pushed, so nothing on
 * koan's node can reach the older copies, and encrypted to a key neither node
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
  /** Root, only to give a directory the kubelet made to uid 1000. */
  const chown = {
    ...unprivileged,
    capabilities: { drop: ["ALL"], add: ["CHOWN"] },
  };
  const resources = {
    requests: { cpu: "10m", memory: "32Mi" },
    limits: { memory: "512Mi" },
  };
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
    initContainers: [
      {
        name: "prepare",
        image: conf.toolsImage,
        command: ["sh", "-c", PREPARE_SCRIPT],
        resources,
        volumeMounts: [
          { name: "tools", mountPath: "/tools" },
          { name: "work", mountPath: "/work" },
          { name: "outbox", mountPath: "/outbox" },
        ],
      },
    ],
    containers: [
      {
        name: "pack",
        image: conf.toolsImage,
        command: ["sh", "-c", packScript(conf.recipient)],
        resources,
        securityContext: owner,
        volumeMounts: [
          { name: "tools", mountPath: "/tools", readOnly: true },
          { name: "work", mountPath: "/work" },
          { name: "outbox", mountPath: "/outbox" },
          // Writable because a reader of a WAL database takes its locks in the
          // `-shm` file beside it.
          { name: "state", mountPath: "/state" },
        ],
      },
    ],
    volumes: [
      { name: "tools", emptyDir: {} },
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
                image: conf.busyboxImage,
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
  const backups = [{ name: "backups", mountPath: "/backups" }];
  cronJob("koan-backup-fetch", conf.fetchSchedule, {
    restartPolicy: "Never",
    automountServiceAccountToken: false,
    nodeSelector: on(conf.backupNode),
    initContainers: [
      {
        name: "own",
        image: conf.busyboxImage,
        command: ["chown", "1000:1000", "/backups"],
        resources,
        securityContext: chown,
        volumeMounts: backups,
      },
    ],
    containers: [
      {
        name: "fetch",
        image: conf.curlImage,
        command: ["sh", "-c", fetchScript(conf.keep)],
        envFrom: secret
          ? [{ secretRef: { name: secret.metadata.name } }]
          : undefined,
        resources,
        securityContext: owner,
        volumeMounts: backups,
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
  /** Names, and HTTPS to the public internet. */
  const outside = [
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
  ];
  policy("koan-backup-pack", { egress: outside });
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
      ...outside,
      {
        to: [{ podSelector: { matchLabels: outboxLabels } }],
        ports: [{ port: PORT }],
      },
    ],
  });
}
