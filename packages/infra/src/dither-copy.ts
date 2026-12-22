import { nodeByName } from "@jaritanet/k8s";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import type { createGarage } from "./garage.ts";
import { MEDIA_NODE } from "./nodes.ts";
import type { R2Bucket } from "./r2.ts";

const IMAGE = "docker.io/rclone/rclone:1.76.1";
/** The pod's `app` label, which Garage admits. */
export const COPY = "dither-copy";

/**
 * Copies dïther's images from Garage to R2, once, and compares every byte.
 *
 * Returns the bucket only when that has succeeded, so what is given it waits. A
 * deploy whose copy fails leaves dïther on Garage.
 *
 * The copies of the database stay behind: dïther has the live one on its own disk
 * and copies it to the new bucket at its first change. Taking them would let a
 * second run put an old database over a newer one.
 */
export function copyToR2(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  from: ReturnType<typeof createGarage>,
  to: R2Bucket,
) {
  const secret = new k8s.core.v1.Secret(
    COPY,
    {
      metadata: { name: COPY, namespace },
      stringData: {
        RCLONE_CONFIG_FROM_TYPE: "s3",
        RCLONE_CONFIG_FROM_PROVIDER: "Other",
        RCLONE_CONFIG_FROM_ENDPOINT: from.endpoint,
        RCLONE_CONFIG_FROM_REGION: from.region,
        RCLONE_CONFIG_FROM_ACCESS_KEY_ID: from.accessKeyId,
        RCLONE_CONFIG_FROM_SECRET_ACCESS_KEY: from.secretAccessKey,
        RCLONE_CONFIG_TO_TYPE: "s3",
        RCLONE_CONFIG_TO_PROVIDER: "Cloudflare",
        RCLONE_CONFIG_TO_ENDPOINT: to.endpoint,
        RCLONE_CONFIG_TO_REGION: to.region,
        RCLONE_CONFIG_TO_ACCESS_KEY_ID: to.accessKeyId,
        RCLONE_CONFIG_TO_SECRET_ACCESS_KEY: to.secretAccessKey,
        // The key reaches the bucket's objects, and may not ask for the bucket.
        RCLONE_CONFIG_TO_NO_CHECK_BUCKET: "true",
      },
    },
    { provider },
  );
  const paths = `from:${from.bucket} to:${to.bucket} --exclude "/state/**"`;
  const job = new k8s.batch.v1.Job(
    COPY,
    {
      metadata: {
        name: COPY,
        namespace,
        // The next deploy runs a failed copy again, rather than wait on it.
        annotations: { "pulumi.com/replaceUnready": "true" },
      },
      spec: {
        // A new Cloudflare key can take a few seconds to be accepted.
        backoffLimit: 4,
        activeDeadlineSeconds: 540,
        template: {
          metadata: { labels: { app: COPY } },
          spec: {
            affinity: nodeByName(MEDIA_NODE),
            restartPolicy: "Never",
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            securityContext: {
              runAsNonRoot: true,
              runAsUser: 65534,
              runAsGroup: 65534,
              seccompProfile: { type: "RuntimeDefault" },
            },
            containers: [
              {
                name: "rclone",
                image: IMAGE,
                command: [
                  "sh",
                  "-ec",
                  `rclone copy ${paths} --ignore-existing --stats-one-line -v
rclone check ${paths} --download --one-way`,
                ],
                env: [{ name: "HOME", value: "/tmp" }],
                envFrom: [{ secretRef: { name: COPY } }],
                securityContext: {
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: { drop: ["ALL"] },
                },
                resources: {
                  requests: { cpu: "50m", memory: "64Mi" },
                  limits: { memory: "1Gi" },
                },
                volumeMounts: [{ name: "tmp", mountPath: "/tmp" }],
              },
            ],
            volumes: [{ name: "tmp", emptyDir: {} }],
          },
        },
      },
    },
    { provider, dependsOn: [secret] },
  );
  return {
    ...to,
    accessKeyId: pulumi.all([to.accessKeyId, job.id]).apply(([id]) => id),
  };
}
