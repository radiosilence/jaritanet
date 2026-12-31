import * as command from "@pulumi/command";
import type * as pulumi from "@pulumi/pulumi";
import type { SshConnection } from "./connection.ts";

/**
 * A command that configures a server: it runs when its script, its standard input,
 * a trigger or the server changes, and not when only the connection does.
 *
 * So a new host key or signing key updates every command by running `cat` over the
 * new connection, which proves it, rather than each script again on a live server.
 * `cat` because it takes in whatever `stdin` holds before it ends. The output of
 * such an update is empty, so a command whose output something reads cannot be one
 * of these.
 *
 * The server's id is a `replacementTrigger`, which stays unequal to the one in the
 * state until the command has run on the new server. `replaceWith` holds only in the
 * deploy that replaces the server, and that one stops at the new server's host key.
 * It is not one of `triggers` because a new entry there runs the command again, while
 * the engine takes the first `replacementTrigger` of a resource as it is.
 *
 * There is no `delete`. Pulumi runs it over the connection the state recorded,
 * so on a server reinstalled with a new host key it would be refused, and the
 * replacement waiting on it with it.
 */
export function createHostCommand(
  name: string,
  {
    server,
    ...args
  }: {
    connection: SshConnection;
    create: pulumi.Input<string>;
    /** What stands for the machine: its id changes when the machine does. */
    server: pulumi.CustomResource;
    stdin?: pulumi.Input<string>;
    triggers?: pulumi.Input<unknown>[];
  },
  opts: pulumi.CustomResourceOptions = {},
) {
  return new command.remote.Command(
    name,
    { ...args, update: "cat >/dev/null" },
    {
      ...opts,
      replaceOnChanges: ["create", "stdin"],
      replacementTrigger: server.id,
    },
  );
}
