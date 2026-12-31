import * as command from "@pulumi/command";
import type * as pulumi from "@pulumi/pulumi";
import type { SshConnection } from "./connection.ts";

/**
 * A command that configures a server: it runs when its script or a trigger
 * changes, and not when only the connection does.
 *
 * So a new host key or signing key updates every command by running `true` over
 * the new connection, which proves it, rather than each script again on a live
 * server. The output of such an update is empty, so a command whose output
 * something reads cannot be one of these.
 *
 * There is no `delete`. Pulumi runs it over the connection the state recorded,
 * so on a server reinstalled with a new host key it would be refused, and the
 * replacement waiting on it with it.
 */
export function createHostCommand(
  name: string,
  args: {
    connection: SshConnection;
    create: pulumi.Input<string>;
    triggers?: pulumi.Input<unknown>[];
  },
  opts: pulumi.CustomResourceOptions = {},
) {
  return new command.remote.Command(
    name,
    { ...args, update: "true" },
    { ...opts, replaceOnChanges: ["create"] },
  );
}
