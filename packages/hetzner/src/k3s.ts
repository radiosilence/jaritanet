import { createGatewayAddress } from "./gateway-address.ts";
import {
  createHostCommand,
  remotePreamble,
  type SshConnection,
} from "@jaritanet/remote";
import * as command from "@pulumi/command";
import type * as hcloud from "@pulumi/hcloud";
import * as pulumi from "@pulumi/pulumi";
import type * as z from "zod";
import type { K3sConfSchema } from "./k3s.schemas.ts";

export function gatewayNodeIp(address: string) {
  return `NODE_IP="${address}"
if ! ip -4 -o addr show dev jnet0 | grep -Fq "inet $NODE_IP/32 "; then
  echo "Gateway address $NODE_IP is absent from jnet0" >&2
  exit 1
fi`;
}

/**
 * Runs a Kubernetes control plane on the gateway VPS itself, and hands its
 * kubeconfig back to Pulumi.
 *
 * The same `pulumi up` creates the server, installs k3s on it, reads the
 * kubeconfig off the box, and builds the Kubernetes provider from that output —
 * Pulumi's dependency graph does the ordering. No secret round-trip, and no
 * cluster credentials living anywhere a human has to rotate.
 *
 * k3s rather than microk8s: roughly half the memory on a box that also carries
 * xray, hysteria and the workloads; a one-command node join, which is how the
 * home node joined; systemd rather than snap, so nothing self-refreshes
 * underneath the VPN.
 *
 * The public API address works before any mesh has started.
 *
 * `--disable-kube-proxy` is not an optimisation: Cilium only implements
 * hostPort when it owns service routing, and Traefik binds one. Running both
 * would also mean two components doing the same job.
 *
 * Note k3s comes up with **no CNI**: `--flannel-backend=none` is what allows
 * Cilium to own networking, and until Cilium is installed the node is NotReady
 * and pods stay Pending. The API server runs on the host network, so Pulumi can
 * still talk to it and install Cilium — but the two belong in the same deploy.
 */
export function createK3s(
  connection: SshConnection,
  server: hcloud.Server,
  k3s: z.infer<typeof K3sConfSchema>,
  apiHost: pulumi.Input<string>,
  // What the cluster, context and user are called in the kubeconfig handed
  // back. k3s calls all three `default`; this package does not know what the
  // cluster is, so the caller says.
  clusterName = "default",
) {
  const hostAddress = createGatewayAddress(
    connection,
    server,
    k3s.gatewayAddress,
  );

  // The public address stays in `tls-san` so the API is still reachable there
  // for CI and for a human whose mesh is the thing that broke.
  //
  // Image garbage collection is the kubelet's, in a drop-in in the directory k3s
  // passes it as `--config-dir`, after k3s's own `00-k3s-defaults.conf`. Left at
  // the defaults it removes nothing until the disk is 85% full, and every
  // release of every app leaves its old image behind: the gateway reached 82%
  // with 279 of its 316 images unused. The kubelet now collects from 70% down to
  // 50%, and removes images unused for three days whatever the disk. The age
  // rule only applies once the kubelet itself has run that long, and every k3s
  // restart or reboot resets it, and patching reboots a cloud box within hours
  // of any update that needs it, so the age rule fires only in quiet weeks; the
  // thresholds are the guarantee. An image removed
  // and wanted again is pulled again. Agents carry the same file
  // (mise-tasks/seed).
  //
  // Agents join with a secret of their own, since the server token also admits
  // servers and opens the datastore's bootstrap data. It is minted before k3s
  // first starts and only then: k3s refuses every start after the one that
  // meets a different agent token (docs/recovery.md, "The cluster's two
  // tokens"). It has a drop-in to itself so that nothing else rewrites it.
  const nodeConfig = createHostCommand(
    "k3s-node-config",
    {
      connection,
      create: pulumi.interpolate`set -euo pipefail
${gatewayNodeIp(k3s.gatewayAddress)}
mkdir -p /etc/rancher/k3s
cat > /etc/rancher/k3s/config.yaml << EOF
node-ip: "$NODE_IP"
tls-san:
  - "${apiHost}"
  - "${server.ipv4Address}"
EOF
agent_token=/etc/rancher/k3s/agent-token.secret
if [ ! -s "$agent_token" ]; then
  if [ -e /var/lib/rancher/k3s/server/cred/passwd ]; then
    echo "$agent_token is missing from a cluster that has started: a new one would stop k3s from starting. Put back the secret the agents hold" >&2
    exit 1
  fi
  (umask 077 && openssl rand -hex 32 > "$agent_token")
fi
mkdir -p /etc/rancher/k3s/config.yaml.d
echo "agent-token-file: $agent_token" > /etc/rancher/k3s/config.yaml.d/50-agent-token.yaml
# k3s keeps its agent directory owner-only, so whatever is created under it
# ahead of the installer is too.
mkdir -p /var/lib/rancher/k3s
(umask 077 && mkdir -p /var/lib/rancher/k3s/agent/etc/kubelet.conf.d)
cat > /var/lib/rancher/k3s/agent/etc/kubelet.conf.d/50-image-gc.conf << 'EOF'
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
imageMaximumGCAge: 72h
imageGCHighThresholdPercent: 70
imageGCLowThresholdPercent: 50
EOF
# Only meaningful where k3s is already running; on a fresh box the installer
# below reads the files at first start and this is a no-op.
if systemctl is-active --quiet k3s; then
  systemctl restart k3s
  # Written is not applied: ask the kubelet for the configuration it loaded.
  # Polling it also waits out the restart, so nothing after this meets an API
  # server that is still coming up.
  # k3s names the node after the hostname, lowercased.
  node=$(hostname | tr '[:upper:]' '[:lower:]')
  configz=""
  for i in $(seq 1 60); do
    # The proxy can still answer on the previous address during migration.
    current=$(k3s kubectl --request-timeout=5s get node "$node" -o jsonpath='{.status.addresses[?(@.type=="InternalIP")].address}' 2>/dev/null) || current=""
    if [ "$current" != "$NODE_IP" ]; then
      sleep 5
      continue
    fi
    configz=$(k3s kubectl --request-timeout=5s get --raw "/api/v1/nodes/$node/proxy/configz" 2>/dev/null) && break
    sleep 5
  done
  if [ "$current" != "$NODE_IP" ]; then
    echo "$node reported InternalIP $current, expected $NODE_IP" >&2
    exit 1
  fi
  case "$configz" in
    *'"imageMaximumGCAge":"72h0m0s"'*) ;;
    *) echo "the kubelet did not load the image GC drop-in" >&2; exit 1 ;;
  esac
fi`,
      triggers: [
        pulumi.output(apiHost),
        server.ipv4Address,
        k3s.gatewayAddress,
        "image-gc-v1",
      ],
    },
    // replaceWith re-runs this on a rebuilt box. A new box usually has a new
    // address, but nothing guarantees it, and the install below has no trigger
    // that moves with the machine at all.
    { dependsOn: [server, hostAddress], replaceWith: [server] },
  );

  const install = createHostCommand(
    "k3s-install",
    {
      connection,
      create: pulumi.interpolate`${remotePreamble}
# Cluster DNS upstream. Without this k3s points kubelet — and so coredns —
# at the host's /etc/resolv.conf, which on Ubuntu is systemd-resolved's stub
# at 127.0.0.53. coredns runs in a pod network namespace, where that address
# is its own loopback and nothing answers, so every external name returns
# SERVFAIL and no pod can reach the internet. The host's real resolv.conf is
# no better here: it lists tailscale's MagicDNS, which would make every
# lookup in the cluster depend on tailscaled.
mkdir -p /etc/rancher/k3s
printf 'nameserver 1.1.1.1\nnameserver 1.0.0.1\n' > /etc/rancher/k3s/resolv.conf
# Idempotent: the installer is a no-op when the pinned version is already there.
curl -sfL https://get.k3s.io | \
  INSTALL_K3S_VERSION="${k3s.version}" \
  INSTALL_K3S_EXEC="server \
    --flannel-backend=none \
    --disable-network-policy \
    --disable-kube-proxy \
    --disable=traefik \
    --disable=servicelb \
    --tls-san ${apiHost} \
    --resolv-conf /etc/rancher/k3s/resolv.conf \
    --write-kubeconfig-mode 0600" \
  sh -s -
# k3s ships the standard CNI plugins in data/cni, but writes no CNI section
# into containerd's config when flannel is disabled — so containerd falls back
# to its own default bin dir, /opt/cni/bin, and never looks at k3s's. Cilium
# installs cilium-cni to that default and is fine; every pod sandbox also needs
# loopback, which is not, and without it every pod fails to create its sandbox
# on a node that reports Ready. Symlinks rather than copies, so a k3s upgrade
# moves the plugins and these follow.
mkdir -p /opt/cni/bin
for plugin in /var/lib/rancher/k3s/data/cni/*; do
  ln -sfn "$plugin" "/opt/cni/bin/$(basename "$plugin")"
done
# The installer returns before the API is up, and everything downstream talks
# to it, so wait for it to actually serve rather than racing it.
for i in $(seq 1 60); do
  k3s kubectl get --raw /readyz >/dev/null 2>&1 && break
  sleep 5
done
k3s kubectl get --raw /readyz >/dev/null`,
      triggers: [k3s.version, pulumi.output(apiHost), "resolv-conf-v1"],
    },
    {
      dependsOn: [server, nodeConfig],
      replaceWith: [server],
      // Whatever the vendor script prints while running as root. Pulumi
      // persists every resource output to state and none of it is worth
      // storing in the clear.
      additionalSecretOutputs: ["stdout"],
    },
  );

  // A read of its own, triggered on the machine rather than on the installer's
  // command line. Everything in the cluster is created through a provider that
  // takes this kubeconfig, so an edit to the install command must not look like
  // new credentials.
  //
  // The server is the trigger because a new server is what mints new
  // credentials: the installer preserves /var/lib/rancher/k3s, so the cluster
  // CA survives any number of reinstalls on the same box. Anything that rotates
  // it out of band, such as `k3s certificate rotate-ca`, is a bump of the tag.
  // The provider's `clusterIdentifier` makes that an update in place.
  //
  // It does not pin the host key, so that this read, and the provider that takes
  // it, stay as the state has them. What it read is compared below, over a
  // connection that does.
  const read = new command.remote.Command(
    "k3s-kubeconfig",
    {
      connection: {
        host: connection.host,
        privateKey: connection.privateKey,
        user: connection.user,
      },
      create: "cat /etc/rancher/k3s/k3s.yaml",
      // A secret output is encrypted in state, and still printed as it is read.
      logging: "none",
      triggers: [server.id, "kubeconfig-v1"],
    },
    {
      dependsOn: [server, install],
      // Cluster-admin client certificate and key. Pulumi persists every
      // resource output to state, so without this it is stored in the clear.
      additionalSecretOutputs: ["stdout"],
      // Neither changes what is read, so an edit to one waits for the next read
      // rather than cause it. That read has to be a replacement, which takes both
      // from here: an update would take them from the state, and print the
      // kubeconfig if it was last read without `logging`.
      ignoreChanges: ["connection", "logging"],
      replaceOnChanges: ["create"],
    },
  );

  // The certificate authority alone, since k3s renews the client certificate
  // beside it. On stdin, because a failed command's error quotes its script.
  const verified = new command.remote.Command(
    "k3s-kubeconfig-check",
    {
      connection,
      stdin: read.stdout.apply(certificateAuthority),
      create: `set -euo pipefail
ca=$(cat)
if [ -z "$ca" ] || ! grep -qF -- "certificate-authority-data: $ca" /etc/rancher/k3s/k3s.yaml; then
  echo "the kubeconfig in the state has another certificate authority than this server's k3s.yaml" >&2
  exit 1
fi`,
    },
    { dependsOn: [read] },
  );

  const kubeconfig = pulumi
    .all([read.stdout, pulumi.output(apiHost)])
    .apply(([cfg, host]) =>
      pulumi.secret(renderKubeconfig(cfg, host, clusterName)),
    );

  return { install, kubeconfig, verified };
}

/**
 * The token an agent joins the cluster with, read off the server.
 *
 * createK3s mints it on the box, apart from the server token, which can also
 * join a server and is never read. Secret, so it is encrypted in state. It is
 * read once: after changing it on the box, have it read again with
 * `pulumi up --replace` and this command's URN.
 */
export function readK3sAgentToken(
  connection: SshConnection,
  server: pulumi.CustomResource,
  install: pulumi.Resource,
) {
  return new command.remote.Command(
    "k3s-agent-token",
    {
      connection,
      create: "cat /var/lib/rancher/k3s/server/agent-token",
      // A secret output is encrypted in state, and still printed as it is read.
      logging: "none",
      triggers: [server.id, "agent-token-v2"],
    },
    {
      dependsOn: [install],
      replaceWith: [server],
      additionalSecretOutputs: ["stdout"],
    },
  ).stdout.apply((t) => t.trim());
}

/**
 * Joins a box to the cluster as a k3s agent, over SSH.
 *
 * The join a seeded home node makes at first boot (mise-tasks/seed),
 * for a box this program reaches instead: the host supplies its address via a config drop-in, since that is how the control plane reaches every kubelet, the
 * same image collection drop-in, the server's k3s version, and the CNI plugin
 * links createK3s explains. Pod DNS for `Default` pods comes from
 * `resolv-conf`, as on the server, so the transports resolve their `dest` and
 * their clients' destinations through 1.1.1.1 rather than through whatever the
 * box's resolver is.
 *
 * `node-name` is set, because a provider names the box (`s67511`) and the
 * workloads select it by the name this program gave it. `taints` are applied
 * at registration, which is the only time k3s applies them: a node joining
 * without its taint would take whatever unconstrained pods the scheduler had
 * waiting in the moment before a later patch. The token lives in a file only
 * root can read, which the installer names rather than copies.
 *
 * `nodePassword` is the caller's, not minted on the box. The server keeps a
 * hash of each node's password and refuses the name to anything presenting a
 * different one, so a rebuilt box would be shut out of its own node until a
 * human deleted the Node. Written before the first start, it is what the
 * agent presents, and a rebuild rejoins as the node it replaces.
 *
 * It waits until the Node is registered, so what labels it next finds it.
 */
export function createK3sAgent(
  name: string,
  connection: SshConnection,
  server: pulumi.CustomResource,
  k3s: z.infer<typeof K3sConfSchema>,
  join: {
    nodePassword: pulumi.Input<string>;
    token: pulumi.Input<string>;
    url: pulumi.Input<string>;
  },
  taints: string[],
  dependsOn: pulumi.Resource[] = [],
) {
  return createHostCommand(
    `${name}-k3s-agent`,
    {
      connection,
      // On stdin, because a command that fails quotes its whole script in the
      // error, a secret one included, and CI's logs are public.
      stdin: pulumi.secret(
        pulumi.interpolate`${join.token}\n${join.nodePassword}\n`,
      ),
      create: pulumi.interpolate`IFS= read -r token && IFS= read -r node_password || exit 1
${remotePreamble}
mkdir -p /etc/rancher/k3s
printf 'nameserver 1.1.1.1\nnameserver 1.0.0.1\n' > /etc/rancher/k3s/resolv.conf
(umask 077 && printf '%s\n' "$token" > /etc/rancher/k3s/agent-token)
(umask 077 && mkdir -p /etc/rancher/node && printf '%s\n' "$node_password" > /etc/rancher/node/password)
cat > /etc/rancher/k3s/config.yaml << EOF
node-name: "${name}"
resolv-conf: /etc/rancher/k3s/resolv.conf
node-taint:
${taints.map((t) => `  - "${t}"`).join("\n")}
EOF
(umask 077 && mkdir -p /var/lib/rancher/k3s/agent/etc/kubelet.conf.d)
cat > /var/lib/rancher/k3s/agent/etc/kubelet.conf.d/50-image-gc.conf << 'EOF'
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
imageMaximumGCAge: 72h
imageGCHighThresholdPercent: 70
imageGCLowThresholdPercent: 50
EOF
# Idempotent: with the pinned version already there the installer only
# rewrites the unit and restarts the agent.
curl -sfL https://get.k3s.io | \
  INSTALL_K3S_VERSION="${k3s.version}" \
  K3S_URL="${join.url}" \
  K3S_TOKEN_FILE=/etc/rancher/k3s/agent-token \
  sh -s - agent
# Registered, not merely running: whatever labels the node next needs the Node
# object to exist. The kubelet's own credentials may read their own Node.
registered() {
  k3s kubectl --kubeconfig /var/lib/rancher/k3s/agent/kubelet.kubeconfig \
    get node "${name}" >/dev/null 2>&1
}
for i in $(seq 1 60); do
  registered && break
  sleep 5
done
registered
# After the agent has unpacked them; see createK3s.
mkdir -p /opt/cni/bin
for plugin in /var/lib/rancher/k3s/data/cni/*; do
  ln -sfn "$plugin" "/opt/cni/bin/$(basename "$plugin")"
done`,
      // Not the version: once joined, the agent Plan upgrades the node, as it
      // does seeded ones, and a re-run here would race it. Not the taints:
      // k3s applies them only at registration.
      triggers: [pulumi.output(join.url), "agent-v1"],
    },
    { dependsOn: [server, ...dependsOn], replaceWith: [server] },
  );
}

/** The cluster's CA certificate in a kubeconfig, base64 as it stands there. */
export function certificateAuthority(kubeconfig: string) {
  const ca = /^\s*certificate-authority-data: (\S+)$/m.exec(kubeconfig)?.[1];
  if (!ca) throw new Error("the kubeconfig names no certificate authority");
  return ca;
}

/**
 * Makes k3s's own kubeconfig usable off the box it came from.
 *
 * k3s writes `server: https://127.0.0.1:6443`, true there and useless anywhere
 * else, so it is rewritten to the name the certificate already covers.
 *
 * It also names the cluster, context and user `default`, which collides with
 * every other kubeconfig on the machine reading this — merging one in either
 * clobbers an existing `default` or renames it by hand every time, and
 * `--context default` says nothing about which cluster it reached.
 *
 * The rename is anchored to `: default` at end of line so it cannot match
 * inside the base64 certificate data, where the string can occur by chance. The
 * optional `-` matters: `users:` writes its entry as `- name: default` while
 * `clusters:` indents `name:` under the item, so a pattern expecting only
 * whitespace renames five of the six and leaves the user behind.
 */
export function renderKubeconfig(
  raw: string,
  apiHost: string,
  clusterName: string,
) {
  return raw
    .replace("https://127.0.0.1:6443", `https://${apiHost}:6443`)
    .replace(
      /^(\s*-?\s*(?:name|cluster|user|current-context):\s*)default$/gm,
      `$1${clusterName}`,
    );
}
