import * as pulumi from "@pulumi/pulumi";

// The same package reference emitted by `pulumi package add` for the
// pinned NetBird Terraform provider. Keep this small adapter in sync with
// the package entry in Pulumi.yaml.
const getPackage = () =>
  pulumi.runtime.registerPackage({
    baseProviderName: "terraform-provider",
    baseProviderVersion: "1.5.1",
    baseProviderDownloadUrl: "",
    packageName: "netbird",
    packageVersion: "0.0.11",
    base64Parameter:
      "eyJyZW1vdGUiOnsidXJsIjoicmVnaXN0cnkub3BlbnRvZnUub3JnL25ldGJpcmRpby9uZXRiaXJkIiwidmVyc2lvbiI6IjAuMC4xMSJ9fQ==",
  });

export class NetbirdProvider extends pulumi.ProviderResource {
  constructor(
    name: string,
    managementUrl: string,
    token: pulumi.Input<string>,
    opts?: pulumi.ResourceOptions,
  ) {
    super(
      "netbird",
      name,
      { managementUrl, token: pulumi.secret(token) },
      opts,
      false,
      getPackage(),
    );
  }
}

export class NetbirdAccountSettings extends pulumi.CustomResource {
  constructor(
    name: string,
    dnsDomain: string,
    opts: pulumi.CustomResourceOptions,
  ) {
    super(
      "netbird:index/accountSettings:AccountSettings",
      name,
      { dnsDomain },
      opts,
      false,
      getPackage(),
    );
  }
}
