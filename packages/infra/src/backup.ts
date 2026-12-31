import { nodeByName } from "@jaritanet/k8s";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { publicEgress } from "./netbird.ts";
import type { backups, telegram } from "./stack.ts";
import { VERSIONS } from "./versions.ts";

/** Whose state to copy: a directory on a node, or a Postgres in the cluster. */
type Service = {
  name: "netbird" | "koan" | "dither" | "seanced" | "mcp-gateway";
  node: string;
  env?: Record<string, string>;
} & (
  | { uid: number; statePath: string }
  | { postgres: { service: string; user: string; secret: string } }
);

/**
 * A daily encrypted copy of a service's state in R2, made by `apps/backup`.
 *
 * It runs as the service's own user, which owns the state, and mounts it
 * read-only. For a Postgres it runs as nobody, and signs in to it over the
 * network. It has no Kubernetes token and reaches only that, public HTTPS and
 * DNS. The bucket's lock and expiry are set by `mise run backups:setup`, since
 * changing them takes more than this credential.
 */
export function createBackup(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  service: Service,
  conf: NonNullable<typeof backups>,
  notify: NonNullable<typeof telegram>,
) {
  const name = `${service.name}-backup`;
  const labels = { app: name };
  const postgres = "postgres" in service ? service.postgres : undefined;
  const state = "postgres" in service ? undefined : service;
  const uid = state?.uid ?? 65534;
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
        egress: [
          ...publicEgress,
          ...(postgres
            ? [
                {
                  to: [
                    { podSelector: { matchLabels: { app: postgres.service } } },
                  ],
                  ports: [{ protocol: "TCP", port: 5432 }],
                },
              ]
            : []),
        ],
      },
    },
    { provider },
  );
  if (postgres)
    new k8s.networking.v1.NetworkPolicy(
      `${name}-source`,
      {
        metadata: { name: `${name}-source`, namespace },
        spec: {
          podSelector: { matchLabels: { app: postgres.service } },
          policyTypes: ["Ingress"],
          ingress: [
            {
              from: [{ podSelector: { matchLabels: labels } }],
              ports: [{ protocol: "TCP", port: 5432 }],
            },
          ],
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
            activeDeadlineSeconds: 1200,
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
                    env: postgres && [
                      // The Service's address, from the variable Kubernetes sets
                      // for it: the resolvers above do not know its name.
                      {
                        name: "PGHOST",
                        value: `$(${postgres.service.toUpperCase().replaceAll("-", "_")}_SERVICE_HOST)`,
                      },
                      { name: "PGUSER", value: postgres.user },
                      {
                        name: "PGPASSWORD",
                        valueFrom: {
                          secretKeyRef: {
                            name: postgres.secret,
                            key: "postgres-password",
                          },
                        },
                      },
                    ],
                    resources: {
                      requests: { cpu: "10m", memory: "128Mi" },
                      limits: { memory: "1Gi" },
                    },
                    securityContext: {
                      runAsNonRoot: true,
                      runAsUser: uid,
                      runAsGroup: uid,
                      readOnlyRootFilesystem: true,
                      allowPrivilegeEscalation: false,
                      capabilities: { drop: ["ALL"] },
                      seccompProfile: { type: "RuntimeDefault" },
                    },
                    volumeMounts: [
                      ...(state
                        ? [
                            {
                              name: "state",
                              mountPath: "/state",
                              readOnly: true,
                            },
                          ]
                        : []),
                      { name: "tmp", mountPath: "/tmp" },
                    ],
                  },
                ],
                volumes: [
                  ...(state
                    ? [
                        {
                          name: "state",
                          hostPath: {
                            path: state.statePath,
                            type: "Directory",
                          },
                        },
                      ]
                    : []),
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
