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
| Jaritanet SMB | Jaritanet TV (Apple TV) | Jaritanet files (lady) | TCP 445 |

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

## Post-quantum key exchange

The account setting `pq_mlkem_mode` is `permissive`. NetBird 0.85.2
uses the stricter of the local and account modes on capable clients.
The Mac requires strict mode. The three servers enable ML-KEM explicitly
and can also talk to older clients. NetBird TV 0.66.2 does not advertise
support, so requiring strict mode on lady would prevent Infuse reaching it.

After an upgrade, send traffic first, then check each peer block in
`netbird status -d` for both a recent handshake and `Quantum resistance:
true`. An idle connection or the global setting alone cannot confirm
protection on a particular link. Test TV playback before making strict
mode the account minimum. This setting covers NetBird links only.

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

## Infuse on Apple TV

At home, keep using lady on the LAN. Avahi advertises the read-only shares
on eno1. For remote use, keep the current Tailscale path until you have
tested playback over NetBird. The current Apple TV is 10.91.174.240.
To set up a replacement, remove the old peer and follow these steps.

1. Install [NetBird TV](https://docs.netbird.io/get-started/install/tvos).
   Set **Settings → Change Server** to `https://bird.blit.cc`, then sign
   in. Match the new peer's address in the dashboard. Leave it out of the
   devices, operators and servers groups.
2. Create **Jaritanet TV** containing just the TV and **Jaritanet files**
   containing just lady. Create **Jaritanet SMB** from TV to files,
   unidirectional TCP port **445** only. The checker recognises this optional
   policy and checks for a single tvOS source. A TV enrolled by setup key
   has no user ID, just like an infrastructure node. Keep it out of the
   server group.
3. In [services.ts](../packages/infra/src/services.ts), add just the TV's
   IPv4 address to Samba's `allowedPeers` via PR. Remove stale addresses
   before re-enrolment. The shares are guest-readable, so keep this list
   narrow. Existing LAN and Tailscale ranges stay in place.
4. After deployment, add lady's NetBird address manually as an SMB server
   in Infuse. Test playback off the LAN. Verify the TV cannot reach SSH.
   To revoke, disable the policy, remove the TV peer and remove its Samba
   address. Run the checks above.

## Before testing k3s routes

Run `mise run netbird:probe` to confirm that marked and unmarked production
traffic still uses Tailscale. Then run `mise run netbird:hosts routes`
with the same API credential as the audit. It reads each Ready node's
Cilium pod route, hostname label, wt0 address and MTU. Only peers in the
validated server group participate. A TV using a setup key has no user ID
and must never qualify as a router on that basis.

The output previews **disabled** Network Routes for isolated test addresses
in 10.98.0.0/24. It writes nothing. Stop on any conflict. The production
prefix in each row is for comparison only. The command needs all nodes
online for verification and is outside the gateway bootstrap graph.

Before enabling any route, test reciprocal non-masqueraded traffic between
isolated peers with source checks on both hosts. NetBird route ACLs cannot
isolate this traffic. Verify Cilium denies, DNS, MTU and return routing before
considering any change to production pod or node routes.
