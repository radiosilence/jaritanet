import { readFileSync } from "node:fs";
import type { SshConnection } from "@jaritanet/hetzner";
import * as command from "@pulumi/command";
import type * as pulumi from "@pulumi/pulumi";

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
    ...(agent
      ? [
          "cat >/usr/local/sbin/jaritanet-recovery-ssh <<'SSHONLY'",
          script("recovery-ssh"),
          "SSHONLY",
          "chmod 755 /usr/local/sbin/jaritanet-recovery-ssh",
          script("agent-address"),
        ]
      : []),
    script("install-routing"),
    agent ? "" : script("retire-tailscale"),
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
