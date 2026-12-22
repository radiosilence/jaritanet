import { nodeByName } from "@jaritanet/k8s";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { publicEgress } from "./netbird.ts";
import type { backups, telegram } from "./stack.ts";
import { VERSIONS } from "./versions.ts";

/**
 * A daily encrypted copy of a service's state in R2, made by `apps/backup`.
 *
 * It runs as the service's own user, which owns the state, and mounts it
 * read-only. It has no Kubernetes token and reaches only public HTTPS and DNS. The bucket's lock and expiry are set by `mise run
 * backups:setup`, since changing them takes more than this credential.
 */
export function createBackup(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  service: {
    name: "netbird" | "koan";
    node: string;
    uid: number;
    statePath: string;
    env?: Record<string, string>;
  },
  conf: NonNullable<typeof backups>,
  notify: NonNullable<typeof telegram>,
) {
  const name = `${service.name}-backup`;
  const labels = { app: name };
  const secret = new k8s.core.v1.Secret(
    name,
    {
      metadata: { namespace },
      stringData: {
        ...service.env,
        SERVICE: service.name,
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
                affinity: nodeByName(service.node),
                // Named, since a node's own resolver can be on its LAN, which the
                // policy blocks.
                dnsPolicy: "None",
                dnsConfig: { nameservers: ["1.1.1.1", "1.0.0.1"] },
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
                      runAsUser: service.uid,
                      runAsGroup: service.uid,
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
                    hostPath: { path: service.statePath, type: "Directory" },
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
