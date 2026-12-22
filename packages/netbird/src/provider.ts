import * as pulumi from "@pulumi/pulumi";
import { UNTRACKED } from "./versions.ts";

/**
 * The netbirdio/netbird Terraform provider, registered as the SDK that `pulumi
 * package add` generates would. That is 63 files needing a build, for the three
 * resources used here; the type tokens are the same, so it could replace this
 * without touching the state.
 */
const netbird = () =>
  pulumi.runtime.registerPackage({
    baseProviderName: "terraform-provider",
    baseProviderVersion: UNTRACKED.bridge,
    baseProviderDownloadUrl: "",
    packageName: "netbird",
    packageVersion: UNTRACKED.netbird,
    base64Parameter: Buffer.from(
      JSON.stringify({
        remote: {
          url: "registry.opentofu.org/netbirdio/netbird",
          version: UNTRACKED.netbird,
        },
      }),
    ).toString("base64"),
  });

/** Reads its token from `NB_PAT` itself, so the token is not in the state. */
export class Provider extends pulumi.ProviderResource {
  constructor(name: string, args: { managementUrl: string }) {
    super("netbird", name, args, {}, false, netbird());
  }
}

/** The provider ignores an argument it does not have, without a word. */
export class Resource extends pulumi.CustomResource {
  constructor(
    kind: "Group" | "Policy" | "Route",
    name: string,
    args: pulumi.Inputs,
    opts: pulumi.CustomResourceOptions,
  ) {
    const type = `netbird:index/${kind.toLowerCase()}:${kind}`;
    super(type, name, args, opts, false, netbird());
  }
}
