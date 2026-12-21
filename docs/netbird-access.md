# Changing NetBird access

Open [bird.blit.cc](https://bird.blit.cc) with the managed NetBird Login
from JARITANET-LOGINS. In **Peers**, match a machine by its NetBird IP
and peer ID before editing its groups. **Access Control → Policies** is
where you change who can initiate a connection. Changes take effect live.
Keep a public SSH session to sympathy open when testing.

## What can reach what

| Policy | Source | Destination | Protocol |
| --- | --- | --- | --- |
| Jaritanet devices | Mac and phone | Each other | All, both ways |
| Jaritanet servers | sympathy, kratt, lady | Each other | ICMP, both ways |
| Jaritanet administration | Jaritanet operators (Mac only) | Jaritanet servers | TCP, any port |
| Jaritanet administration udp | Same Mac | Jaritanet servers | UDP, any port |
| Jaritanet administration icmp | Same Mac | Jaritanet servers | ICMP |

Leave Default disabled. Use one policy per protocol and turn off
**Bidirectional** for administration. On the pinned release a single
multi-rule POST retained only its first rule. The All protocol can become
bidirectional. Access grants combine, so check other policies too.
A peer absent from the desktop list can simply lack a shared policy.
An idle peer may connect only when traffic starts.

**To narrow the Mac to SSH**, edit Jaritanet administration, keep TCP and
enter port 22. Disable the UDP and ICMP policies. Test a new SSH session.
To undo, clear the TCP port restriction and re-enable the other two policies.
To remove access entirely, disable all three. No profile reset is needed.

This is ordinary OpenSSH. The NetBird SSH server stays off. These examples
reuse keys already trusted under the original host names. Check current
addresses with `netbird status -d` after rebuilding or renumbering.

```sh
ssh -o HostKeyAlias=46.224.208.89 root@10.91.5.143
ssh -o HostKeyAlias=185.194.53.190 root@10.91.10.115
ssh -o HostKeyAlias=lady jc@10.91.195.101
```

If peers appear but SSH times out, check the last WireGuard handshake and
quantum resistance in `netbird status -d`. A strict Mac requires participating
peers to support ML-KEM. The server installer enables it. Keep the existing
Mac setting. A policy allows packets, while SSH keys and application-level
allowlists still control access.

## Audit and recreate

Pulumi stages binaries. NetBird stores the live policies. The CLI checks
them and creates missing rules only when explicitly asked. For the API tasks
use an expiring admin PAT in the credential field of the 1Password API
Credential item `Private/Jaritanet NetBird API`. Do not put it in Git or a
seed. Revoke it after use.

```sh
mise run netbird:hosts audit
mise run netbird:hosts check
mise run netbird:probe
mise run k3s:check-gateway
```

After [initial account setup](architecture.md#parallel-netbird-enrolment),
run `mise run netbird:hosts operator <mac-peer-id>` to create the operator
group and missing administration policies. It leaves disabled policies and
port restrictions intact. Deleting a policy lets this command recreate it
with all ports. For a permanent change, update `administration`,
`grantOperator` and `checkExtra` in
[netbird-hosts.ts](../packages/infra/src/netbird-hosts.ts) and its tests.
A new unrecognised enabled policy stops further server enrolment until
reviewed. A normal Pulumi deploy leaves dashboard edits alone.

## Recover Tailscale on lady from outside the LAN

Connect the operator Mac to NetBird. From the repo run:

```sh
mise run netbird:recover-lady
```

This connects over NetBird to 10.91.195.101 as jc, checks the existing SSH
host key for 100.74.66.121 and verifies the hostname. It enables and starts
tailscaled, calls plain `tailscale up` to retain settings, checks lady's
expected Tailscale IP and tests the gateway API over tailscale0. It needs
the Mac's SSH key and noninteractive sudo. No NetBird management token is
needed. If at home, use `LADY_HOST=192.168.50.138 mise run netbird:recover-lady`
to use the LAN with the same host key check.

Before a short service-stop test, with Tailscale healthy, run:

```sh
mise run netbird:recover-lady arm
mise run netbird:recover-lady check
```

Check that the timer is active. It runs the restore on lady in five minutes
even if SSH disconnects. Re-arm before each attempt. The timer is transient
and disappears at reboot. Leave tailscaled enabled at boot and only stop
the service for a temporary trial. Do not log out or delete state. If the
registration has expired the timer cannot reauthenticate the machine.

This recovers the existing Tailscale service only. It cannot undo changes
to Kubernetes node identity or route ownership. Keep the current cluster
paths intact until a separate rollback for those changes is in place.
Verify with `mise run netbird:probe` and `mise run k3s:check-gateway`.

## Infuse on Apple TV

At home, keep using lady on the LAN. Avahi advertises the read-only shares
on eno1. For remote use, keep the current Tailscale path until you have
tested the following over NetBird.

1. Install [NetBird TV](https://docs.netbird.io/get-started/install/tvos).
   Set **Settings → Change Server** to `https://bird.blit.cc`, then sign
   in. Match the new peer's address in the dashboard. Leave it out of the
   devices, operators and servers groups.
2. Create **Jaritanet TV** containing just the TV and **Jaritanet files**
   containing just lady. Create **Jaritanet SMB** from TV to files,
   unidirectional TCP port **445** only. The checker recognises this optional
   policy and expects the third personal peer in the TV group alone.
3. Samba accepts the NetBird subnet alongside the LAN and Tailscale.
   NetBird policy limits remote TV access to TCP 445 on lady. The Samba
   shares are read-only and guest-accessible.
4. After deployment, add lady's NetBird address manually as an SMB server
   in Infuse. Test playback off the LAN. Verify the TV cannot reach SSH.
   To revoke, disable the policy and remove the TV peer. Run the checks above.

## Checking the server transport

Run `sudo netbird status -d` on each server. For each server pair, check
both ICE endpoints even when the connection says P2P. Expect public addresses
between sites. A Tailscale, pod or jnet address can put WireGuard inside
Tailscale and cause fragmentation at its 1280-byte MTU. The enrolment helper
excludes interface prefixes `tailscale,cilium,lxc,jnet` and uses UDP 41820
because Hysteria redirects 50000–59999, including NetBird’s default 51820.

Enrolment leaves existing profiles alone. To update one, use SSH independent
of NetBird and save a root-only copy of `/var/lib/netbird/default.json`.
Run `sudo netbird down`, then the helper’s `netbird up` command with the
existing hostname and **omit** `--setup-key-file` and its argument. Check
the endpoints again. To roll back, stop the NetBird service, restore the
saved profile with mode 0600 and restart the service. Remove the temporary
copy after verification.

## Checking a single-node migration

Run `mise run netbird:probe` before switching routes and again after rollback.
During a lady-only trial, run `mise run netbird:probe lady`. Every link to
or from lady must use wt0 while kratt and sympathy must still reach each
other over tailscale0. The check asks the kernel for both node and pod
destinations using default, node and Cilium host source addresses with
three packet marks. It changes no routes. A pass only verifies route
selection. Check actual pod source addresses, policy denies, DNS, MTU
and kubelet access separately before stopping tailscaled.
## Rehearsing route management

Run `mise run netbird:hosts routes` for a read-only plan. This requires
the operator API credential and Kubernetes access. The planner checks the
server group against live node identities, addresses, MTUs and routes.
It derives disposable /32s inside 10.98.0.0/24 from the pod subnet numbers.
Only the server group is eligible, even if the TV also used a setup key.

With no active setup keys, routes or Networks and server routing still
disabled, run `mise run netbird:hosts rehearse`. It creates **disabled**
non-masqueraded routes, verifies each record, removes its own records and
checks the baseline again. Avoid concurrent management edits. If interrupted,
audit the routes before retrying. Inspect any remaining test records by
network ID, peer and prefix before removing them. A successful rehearsal
only proves API behaviour. No packets traverse these routes.
