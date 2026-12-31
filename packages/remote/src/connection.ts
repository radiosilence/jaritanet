import type * as pulumi from "@pulumi/pulumi";

/**
 * An SSH connection to a server, wherever it was provisioned.
 *
 * `hostKey` is the server's public host key as one `known_hosts` line has it,
 * type then base64. It is required because without one the provider accepts
 * whatever answers at the address.
 */
export type SshConnection = {
  host: pulumi.Output<string>;
  hostKey: string;
  privateKey: pulumi.Output<string>;
  user: string;
};
