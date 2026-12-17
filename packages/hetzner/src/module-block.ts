import * as k8s from "@pulumi/kubernetes";
import type * as pulumi from "@pulumi/pulumi";

/**
 * Kernel modules no node loads, each with the reason it is refused.
 *
 * `tls` is kTLS. CVE-2026-145930 ("Dirty Wrap", 4.20 up to 6.1.195, 6.6.165,
 * 6.12.122, 6.18.68 and 7.3.9) lets a process that can only read a file
 * overwrite its page cache, which is root from any container on a host where
 * the module is loaded. Nothing here uses kTLS: Traefik, xray and hysteria do
 * TLS and QUIC in userspace, and Cilium is not configured for it. The mainline
 * boxes had the fix within hours; Canonical's kernel on the home nodes had none
 * when it was published, and those are the nodes that run séanced and the
 * dither workers over files from strangers. Drop the entry once every node's
 * kernel carries the fix.
 *
 * A blacklist is not enough, since `bonding` pulls `tls` in by dependency;
 * `install <name> /bin/false` refuses every load, explicit or not.
 */
const BLOCKED = ["tls"];

/**
 * Keeps {@link BLOCKED} out of every node's kernel.
 *
 * A DaemonSet because the home nodes are joined from a cloud-init seed and
 * Pulumi holds no SSH connection to them, the same reason the k3s upgrade
 * Plans exist. Each pod enters the host's mount namespace, writes the modprobe
 * rule there, and unloads each module that is loaded and unused, every five
 * minutes, so a file removed by hand or a node joined later is corrected
 * without a deploy. A module still in use stays loaded and is logged, rather
 * than pulling `bonding` out from under a node's network. The standalone edges
 * are not in the cluster and are not covered; they boot Zabbly's mainline
 * kernel, which patches ahead of any rule here.
 *
 * Privileged with the host's PID namespace, which is what `nsenter` into PID
 * 1's mount namespace needs; like the other host-managing DaemonSets it has
 * no service account token and runs nothing but the loop below.
 */
export function createModuleBlock(
  provider: k8s.Provider,
  dependsOn: pulumi.Resource[] = [],
) {
  const app = "module-block";
  const rules = BLOCKED.map((m) => `install ${m} /bin/false`).join("\\n");
  return new k8s.apps.v1.DaemonSet(
    app,
    {
      metadata: { name: app, namespace: "kube-system" },
      spec: {
        selector: { matchLabels: { app } },
        template: {
          metadata: { labels: { app } },
          spec: {
            hostPID: true,
            automountServiceAccountToken: false,
            // Every node, the control plane and cordoned ones included.
            tolerations: [{ operator: "Exists" }],
            containers: [
              {
                name: app,
                image: "busybox:1.38",
                command: [
                  "sh",
                  "-c",
                  `while true
do
  nsenter -t 1 -m -- sh -c '
    printf "${rules}\\n" > /etc/modprobe.d/jaritanet-blocked.conf.tmp
    mv /etc/modprobe.d/jaritanet-blocked.conf.tmp /etc/modprobe.d/jaritanet-blocked.conf
    for m in ${BLOCKED.join(" ")}; do
      [ -d "/sys/module/$m" ] || continue
      modprobe -r "$m" 2>/dev/null && echo "unloaded $m" || echo "$m is loaded and in use by: $(ls /sys/module/$m/holders)"
    done'
  sleep 300
done`,
                ],
                securityContext: { privileged: true },
                resources: {
                  requests: { cpu: "5m", memory: "16Mi" },
                  limits: { memory: "64Mi" },
                },
              },
            ],
          },
        },
      },
    },
    { provider, dependsOn },
  );
}
