import { readFileSync } from "node:fs";
import type { SshConnection } from "@jaritanet/hetzner";
import * as command from "@pulumi/command";
import type * as pulumi from "@pulumi/pulumi";

/** Stage after ingress or agent join. No reverse dependency on management. */
export function stageNetbird(
  name: string,
  connection: SshConnection,
  server: pulumi.CustomResource,
  ready: pulumi.Resource,
) {
  const script = readFileSync(
    new URL("../scripts/install-netbird.sh", import.meta.url),
    "utf8",
  );
  return new command.remote.Command(
    `${name}-netbird-client`,
    {
      connection,
      create: script,
      update: script,
      triggers: [server.id],
    },
    { dependsOn: [ready], replaceWith: [server] },
  );
}
