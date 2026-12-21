import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** No gateway resource depends on the controller or a successful sync. */
export function createRouteController(
  provider: k8s.Provider,
  namespace: pulumi.Input<string>,
  gateway: string,
  host: string,
  token: string,
  apply: boolean,
) {
  const name = "netbird-routes";
  const metadata = { name, namespace };
  const labels = { app: name };
  const account = new k8s.core.v1.ServiceAccount(
    name,
    { metadata },
    { provider },
  );
  const role = new k8s.rbac.v1.ClusterRole(
    name,
    {
      metadata: { name },
      rules: [
        { apiGroups: [""], resources: ["nodes"], verbs: ["list", "watch"] },
      ],
    },
    { provider },
  );
  new k8s.rbac.v1.ClusterRoleBinding(
    name,
    {
      metadata: { name },
      roleRef: {
        apiGroup: "rbac.authorization.k8s.io",
        kind: "ClusterRole",
        name: role.metadata.name,
      },
      subjects: [
        { kind: "ServiceAccount", namespace, name: account.metadata.name },
      ],
    },
    { provider },
  );
  const secret = new k8s.core.v1.Secret(
    name,
    { metadata, stringData: { token: pulumi.secret(token) } },
    { provider },
  );
  const data = Object.fromEntries(
    ["controller.ts", "routes.ts", "pods.ts"].map((file) => [
      file,
      readFileSync(
        new URL("../../../tools/netbird/" + file, import.meta.url),
        "utf8",
      ),
    ]),
  );
  const code = new k8s.core.v1.ConfigMap(
    name,
    { metadata, data },
    { provider },
  );
  new k8s.apps.v1.Deployment(
    name,
    {
      metadata: {
        ...metadata,
        annotations: { "pulumi.com/skipAwait": "true" },
      },
      spec: {
        replicas: 1,
        strategy: { type: "Recreate" },
        selector: { matchLabels: labels },
        template: {
          metadata: {
            labels,
            annotations: {
              "code-hash": createHash("sha256")
                .update(JSON.stringify(data))
                .digest("hex"),
            },
          },
          spec: {
            serviceAccountName: account.metadata.name,
            dnsPolicy: "Default",
            nodeSelector: { "kubernetes.io/hostname": gateway },
            securityContext: {
              runAsNonRoot: true,
              runAsUser: 1000,
              seccompProfile: { type: "RuntimeDefault" },
            },
            containers: [
              {
                name,
                image: "docker.io/library/node:24-alpine",
                command: ["node", "/app/controller.ts"],
                securityContext: {
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: { drop: ["ALL"] },
                },
                env: [
                  {
                    name: "NODE_EXTRA_CA_CERTS",
                    value:
                      "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
                  },
                  { name: "HOST", value: host },
                  { name: "APPLY", value: String(apply) },
                ],
                volumeMounts: [
                  { name: "code", mountPath: "/app", readOnly: true },
                  {
                    name: "credentials",
                    mountPath: "/credentials",
                    readOnly: true,
                  },
                ],
                resources: {
                  requests: { cpu: "10m", memory: "64Mi" },
                  limits: { memory: "192Mi" },
                },
              },
            ],
            volumes: [
              { name: "code", configMap: { name: code.metadata.name } },
              {
                name: "credentials",
                secret: { secretName: secret.metadata.name },
              },
            ],
          },
        },
      },
    },
    { provider },
  );
}
