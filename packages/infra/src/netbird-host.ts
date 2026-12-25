import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { SshConnection } from "@jaritanet/hetzner";
import * as command from "@pulumi/command";
import * as k8s from "@pulumi/kubernetes";
import type * as pulumi from "@pulumi/pulumi";
import { MEDIA_NODE } from "./nodes.ts";

const script = (name: string) =>
  readFileSync(
    new URL("../../hetzner/scripts/" + name + ".sh", import.meta.url),
    "utf8",
  );

// Same host files as the home seed. The gateway starts independently.
export function stageNetbird(
  name: string,
  connection: SshConnection,
  server: pulumi.CustomResource,
  ready: pulumi.Resource,
  agent: boolean,
) {
  const install = [
    script("install-netbird"),
    "cat >/usr/local/sbin/jaritanet-mesh-routing <<'ROUTING'",
    script("netbird-routing"),
    "ROUTING",
    "chmod 755 /usr/local/sbin/jaritanet-mesh-routing",
    ...(agent ? [script("agent-address")] : []),
    script("install-routing"),
    script("retire-tailscale"),
  ].join("\n");
  return new command.remote.Command(
    `${name}-netbird-client`,
    {
      connection,
      create: install,
      update: install,
      triggers: [server.id],
    },
    { dependsOn: [ready], replaceWith: [server] },
  );
}

/** By digest, since it runs as root on the host and a tag can be moved. */
const HOST_SHELL =
  "docker.io/library/busybox:1.38@sha256:850f8d5ddea5167d5818f023fbbf809d9dcffc9d3c844e597e26b27b401ab7d5";

/** Puts the script in place on the host from inside a Job, and runs it. */
const INSTALL_ROUTING = `nsenter -t 1 -m -u -i -n -- sh -ec '
  file=/usr/local/sbin/jaritanet-mesh-routing
  cat > "$file.new"
  test -s "$file.new"
  sh -n "$file.new"
  chmod 755 "$file.new"
  mv "$file.new" "$file"
  exec "$file"
' < /run/mesh-routing/netbird-routing.sh`;

/**
 * Keeps jaritanet-mesh-routing on lady, which has no SSH from here, the same as
 * on the other nodes. The controller that upgrades k3s runs a Job there when the
 * script changes. lady's agent dials the API's public address, so this arrives
 * even while the mesh is down.
 *
 * It then runs the script as a deploy does over SSH, since the timer leaves an
 * existing guard as it is.
 */
export function createMeshRouting(
  provider: k8s.Provider,
  upgrades: { controller: pulumi.Resource },
) {
  const metadata = { name: "mesh-routing", namespace: "system-upgrade" };
  const routing = script("netbird-routing");
  const secret = new k8s.core.v1.Secret(
    "mesh-routing-script",
    { metadata, stringData: { "netbird-routing.sh": routing } },
    { provider, dependsOn: [upgrades.controller] },
  );
  return new k8s.apiextensions.CustomResource(
    "mesh-routing",
    {
      apiVersion: "upgrade.cattle.io/v1",
      kind: "Plan",
      metadata,
      spec: {
        concurrency: 1,
        nodeSelector: { matchLabels: { "kubernetes.io/hostname": MEDIA_NODE } },
        secrets: [{ name: metadata.name, path: "/run/mesh-routing" }],
        serviceAccountName: "system-upgrade",
        version: createHash("sha256")
          .update(routing)
          .digest("hex")
          .slice(0, 12),
        upgrade: {
          image: HOST_SHELL,
          command: ["sh", "-ec"],
          args: [INSTALL_ROUTING],
        },
      },
    },
    { provider, dependsOn: [secret] },
  );
}
