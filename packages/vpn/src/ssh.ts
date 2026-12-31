import type * as pulumi from "@pulumi/pulumi";

/**
 * Resource-name prefix for a node. Empty name = the primary node, keeping its
 * original resource names so Pulumi doesn't replace live infrastructure;
 * additional nodes pass a name and get prefixed names.
 */
export const resourcePrefix = (name: string) => (name ? `${name}-` : "");

/**
 * What a transport installed over SSH is called and runs on.
 *
 * `server` is any resource that stands for the machine, so these installers work
 * against any host with an SSH port, cloud provider or not.
 */
export type SystemdOpts = {
  name?: string;
  server: pulumi.CustomResource;
};
