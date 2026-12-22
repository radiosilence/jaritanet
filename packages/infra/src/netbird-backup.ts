import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { publicEgress, STATE_PATH, UID } from "./netbird.ts";
import type { backups, telegram } from "./stack.ts";
import { VERSIONS } from "./versions.ts";

/**
 * A daily encrypted copy of NetBird's state in R2, made by `apps/backup`.
 *
 * It runs as the server's own user, which owns the state, and mounts it
 * read-only. Like the server it has no Kubernetes token and reaches only public
 * HTTPS and DNS. The bucket's lock and expiry are set by `mise run
 * backups:setup`, since changing them takes more than this credential.
 */
export function createNetbirdBackup(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  gateway: string,
  storeId: string,
  conf: NonNullable<typeof backups>,
  notify: NonNullable<typeof telegram>,
) {
  const name = "netbird-backup";
  const labels = { app: name };
  const secret = new k8s.core.v1.Secret(
    name,
    {
      metadata: { namespace },
      stringData: {
        STORE_ID: storeId,
        BACKUP_URL: conf.url,
        BACKUP_RECIPIENT: conf.recipient,
        AWS_ACCESS_KEY_ID: conf.accessKeyId,
        AWS_SECRET_ACCESS_KEY: pulumi.secret(conf.secretAccessKey),
        TELEGRAM_BOT_TOKEN: pulumi.secret(notify.botToken),
        TELEGRAM_CHAT_ID: notify.chatId,
      },
    },
    { provider },
  );
  const policy = new k8s.networking.v1.NetworkPolicy(
    name,
    {
      metadata: { name, namespace },
      spec: {
        podSelector: { matchLabels: labels },
        policyTypes: ["Ingress", "Egress"],
        egress: publicEgress,
      },
    },
    { provider },
  );
  new k8s.batch.v1.CronJob(
    name,
    {
      metadata: { name, namespace },
      spec: {
        schedule: "30 3 * * *",
        timeZone: "Etc/UTC",
        concurrencyPolicy: "Forbid",
        jobTemplate: {
          spec: {
            backoffLimit: 1,
            activeDeadlineSeconds: 900,
            ttlSecondsAfterFinished: 7 * 24 * 3600,
            template: {
              metadata: { labels },
              spec: {
                restartPolicy: "Never",
                nodeSelector: { "kubernetes.io/hostname": gateway },
                dnsPolicy: "Default",
                automountServiceAccountToken: false,
                containers: [
                  {
                    name,
                    image: VERSIONS.backup,
                    envFrom: [{ secretRef: { name: secret.metadata.name } }],
                    resources: {
                      requests: { cpu: "10m", memory: "128Mi" },
                      limits: { memory: "1Gi" },
                    },
                    securityContext: {
                      runAsNonRoot: true,
                      runAsUser: UID,
                      runAsGroup: UID,
                      readOnlyRootFilesystem: true,
                      allowPrivilegeEscalation: false,
                      capabilities: { drop: ["ALL"] },
                      seccompProfile: { type: "RuntimeDefault" },
                    },
                    volumeMounts: [
                      { name: "state", mountPath: "/state", readOnly: true },
                      { name: "tmp", mountPath: "/tmp" },
                    ],
                  },
                ],
                volumes: [
                  {
                    name: "state",
                    hostPath: { path: STATE_PATH, type: "Directory" },
                  },
                  { name: "tmp", emptyDir: { sizeLimit: "2Gi" } },
                ],
              },
            },
          },
        },
      },
    },
    { provider, dependsOn: [policy] },
  );
}
