import { nodeByName } from "@jaritanet/k8s";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { publicEgress } from "./netbird.ts";
import type { backups, telegram } from "./stack.ts";
import { VERSIONS } from "./versions.ts";

/** Whose state to copy: a directory on a node, a service in the cluster, or both. */
type Service = {
  name: "netbird" | "koan" | "dither" | "seanced" | "mcp-gateway";
  node: string;
  env?: Record<string, string>;
  state?: { uid: number; path: string };
  source?: {
    /** The name of its Service and the `app` label of its pods. */
    app: string;
    port: number;
    /** How to reach it, given its address. */
    env: (host: string) => k8s.types.input.core.v1.EnvVar[];
  };
};

export const fromSecret = (name: string, key: string) => ({
  valueFrom: { secretKeyRef: { name, key } },
});

/**
 * A daily encrypted copy of a service's state in R2, made by `apps/backup`.
 *
 * It runs as the service's own user, which owns the state, and mounts it
 * read-only, or as nobody when there is none. It has no Kubernetes token and
 * reaches only its source in the cluster, public HTTPS and DNS. The bucket's lock
 * and expiry are set by `mise run backups:setup`, since changing them takes more
 * than this credential.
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
  const { source, state } = service;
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
          ...(source
            ? [
                {
                  to: [{ podSelector: { matchLabels: { app: source.app } } }],
                  ports: [{ protocol: "TCP", port: source.port }],
                },
              ]
            : []),
        ],
      },
    },
    { provider },
  );
  if (source)
    new k8s.networking.v1.NetworkPolicy(
      `${name}-source`,
      {
        metadata: { name: `${name}-source`, namespace },
        spec: {
          podSelector: { matchLabels: { app: source.app } },
          policyTypes: ["Ingress"],
          ingress: [
            {
              from: [{ podSelector: { matchLabels: labels } }],
              ports: [{ protocol: "TCP", port: source.port }],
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
            activeDeadlineSeconds: 3600,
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
                    // The address is in a variable Kubernetes sets for each
                    // Service: the resolvers above do not know its name.
                    env: source?.env(
                      `$(${source.app.toUpperCase().replaceAll("-", "_")}_SERVICE_HOST)`,
                    ),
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
                            path: state.path,
                            type: "Directory",
                          },
                        },
                      ]
                    : []),
                  { name: "tmp", emptyDir: { sizeLimit: "10Gi" } },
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
