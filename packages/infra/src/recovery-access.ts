import * as tailscale from "@pulumi/tailscale";
import type * as pulumi from "@pulumi/pulumi";

/**
 * The tailnet's policy: the owner may reach sshd on lady, and nothing else is
 * reachable. It is at home behind NAT, so with NetBird down Tailscale is the
 * only way in; every other host has public SSH and does not run it.
 * `recovery-ssh.sh` in packages/hetzner/scripts is the matching guard on the
 * host. The resource was imported, so its name stays.
 */
export function createRecoveryAccess(oauthClientSecret: pulumi.Input<string>) {
  const provider = new tailscale.Provider("tailscale", {
    oauthClientId: "kwGpaNTK9Y11CNTRL",
    oauthClientSecret,
    tailnet: "zonkey-jazz.ts.net",
  });
  const owner = "jc@blit.cc";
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
            dst: ["100.74.66.121:22"],
          },
        ],
        ssh: [],
      }),
    },
    { provider, retainOnDelete: true },
  );
}
