import * as tailscale from "@pulumi/tailscale";
import type * as pulumi from "@pulumi/pulumi";

// Keep the imported policy resource and its original name. Only sshd on
// the two recovery hosts is reachable. No routes, exit nodes or Tailscale SSH.
export function createRecoveryAccess(oauthClientSecret: pulumi.Input<string>) {
  const provider = new tailscale.Provider("tailscale", {
    oauthClientId: "kwGpaNTK9Y11CNTRL",
    oauthClientSecret,
    tailnet: "zonkey-jazz.ts.net",
  });
  // The tailnet signs in through GitHub, so its user is a login, not an email.
  const owner = "radiosilence@github";
  return new tailscale.Acl(
    "tailnet-policy",
    {
      acl: JSON.stringify({
        tagOwners: { "tag:server": [owner], "tag:ci": [owner] },
        acls: [
          {
            action: "accept",
            src: [owner],
            proto: "tcp",
            dst: ["100.74.66.121:22", "100.124.216.79:22"],
          },
        ],
        ssh: [],
        // Tailscale refuses a policy that fails this, so none can lock the
        // owner out of lady.
        tests: [{ src: owner, proto: "tcp", accept: ["100.74.66.121:22"] }],
      }),
    },
    { provider, retainOnDelete: true },
  );
}
