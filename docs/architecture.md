# Architecture

JARITANET is a personal anti-censorship + egress stack. A sing-box client picks
**how it enters** (which gateway/transport) and **where it egresses** (direct,
or via an exit node), all coordinated by one Pulumi program. This doc covers the
topology and transport layer; for the package layout and secrets see the
[README](../README.md).

Everything runs on one Hetzner VPS that hosts its own k3s cluster. The VPN
transports, the DNS cache, the tailnet relay, Traefik and the web services are
all workloads in it. The box itself runs k3s and sshd and nothing else.

## The whole system, end to end

The gateway is the **hub**. A client picks how it *enters* (`entry-select`) and
where it *egresses* (`exit-select`). Everything transits an entry; an exit is a
second hop past it, over the tailnet.

```mermaid
flowchart TD
  CLIENT["sing-box client (VPN)"]
  VISITOR["public visitor / probe<br/>(no VLESS creds)"]

  subgraph vps["sympathy — Hetzner VPS"]
    subgraph entry["transports — DaemonSets, hostNetwork"]
      XR["Xray VLESS-REALITY<br/>tcp :443"]
      HY["Hysteria2 + Salamander<br/>udp :443 / :3478 / :4500"]
      UB["unbound<br/>127.0.0.1:53"]
    end
    TR["Traefik — TLS + routing<br/>hostPort 8443"]
    subgraph apps["services — Deployment + Service + IngressRoute"]
      BL["blit"]
      MCP["mcp-gateway"]
      PROF["singbox-profiles"]
    end
    FREE["direct egress"]
    TR --> BL
    TR --> MCP
    TR --> PROF
  end

  VPSIP(("internet — VPS IP"))

  CLIENT -->|reality| XR
  CLIENT -->|hy2| HY
  CLIENT -.->|"DNS through the tunnel"| UB
  VISITOR -->|"HTTPS to blit.cc"| XR

  XR -->|"unmatched → 127.0.0.1:8443"| TR
  XR -->|"matched"| FREE
  HY -->|"authenticated"| FREE
  FREE ==> VPSIP
  UB ==>|"DoT :853"| VPSIP
```

On the shared `:443`, Xray (TCP) and Hysteria2 (UDP) classify the connection: a
valid VPN client is proxied; an unmatched TLS connection — a real visitor or an
active probe — is forwarded to `dest 127.0.0.1:8443`, which is Traefik's
`hostPort`. Both live in the host's network namespace, so that loopback address
means what it says and never leaves the box. It is absent from the firewall's
inbound allow-list (`:22`, `:80`, `:443`, `:6443`, Hysteria2's UDP ports), so
nothing outside can reach it.

There is no tunnel between the gateway and the cluster: they are the same box,
and tunnelling one to itself buys nothing. Traefik binds a host port and Xray
relays to it over loopback.

Tailnet `100.x` isn't drawn here — it rides the same entry transports and the
gateway dials it locally over `tailscale0`; see
[Tailnet over the tunnel](#tailnet-over-the-tunnel-censorship-resistant-100x).

## The two data planes

The VPS wears two hats at once:

1. **Reverse proxy** for the public services it hosts (`blit.cc`, the MCP
   gateway, the profile server). Visitors hit `:443`, are classified as
   non-clients, and are relayed to Traefik in the same cluster.
2. **Censorship-resistant VPN egress** for the owner's devices. sing-box
   clients connect over Hysteria2 or VLESS-REALITY and egress to the open
   internet directly from the VPS. Measured at 1.0Gbit — `hostNetwork` means the
   transports bind the real NIC with no translation in the path, so running them
   as pods costs nothing.

The neat part: those two jobs share TCP `:443` deliberately. A public visitor
who doesn't hold a VLESS credential is treated by REALITY as untrusted and
**forwarded to the real service** — so the "decoy" that hides the proxy is
genuine, organically-visited traffic, not a fake.

```mermaid
flowchart LR
    subgraph client["Owner devices"]
        SB["sing-box<br/>auto = urltest of hy2 + reality"]
    end

    subgraph pub["Public visitors"]
        BR["browser<br/>(no VLESS creds)"]
    end

    subgraph vps["sympathy — VPS + its own k3s"]
        XR["Xray VLESS-REALITY<br/>tcp 443"]
        HY["Hysteria2 + Salamander<br/>udp 443"]
        TR["Traefik<br/>TLS termination + routing"]
        SVC["blit · mcp-gateway · profiles"]
        FREE["direct egress"]
    end

    INET(("Open internet"))

    BR -->|"HTTPS to blit.cc"| XR
    SB -->|"reality"| XR
    SB -->|"hy2"| HY

    XR -->|"matched client"| FREE
    HY --> FREE
    FREE --> INET

    XR -->|"unmatched → dest"| TR --> SVC
```

## Gateway bootstrap

The gateway needs local ingress before a remote entry can enrol through it.
Traefik selects the gateway by hostname. The gateway entry label starts Xray,
and each remote entry receives its label after its own site is ready. On a
fresh gateway, Pulumi checks the HTTPS handoff on loopback. Waiting for the
shared Xray rollout would block recovery of an offline labelled entry. Pulumi
can still report a failed SSH connection to an offline entry. Rerun the
deployment when the entry returns.

`gateway.k3s.gatewayAddress` controls the migration. In `prepare`, systemd
assigns `10.99.0.1/32` to a dummy interface before k3s starts. The gateway
advertises that host route alongside its pod range. All nodes consult table 52
for that address before Tailscale checks packet marks. The existing server
and agents continue to use their tailnet addresses.

Before switching to `active` and after each change of address, run
`mise run k3s:check-gateway` with all expected nodes online. It checks the
route from each host and TCP 6443 and 10250 from both the host and a pod
on each registered node. It also binds the new address as the source for
connections to each agent kubelet. Pass the IP as the first argument if it
changes. The gateway should show the address on `ip -4 addr show jnet0`
after a reboot. If the policy is managed outside Pulumi, approve only the
gateway's /32 alongside the existing pod routes.

In `active`, the server reads its node IP from configuration and starts
without waiting for mesh enrolment. Cilium uses the public API endpoint.
On an existing cluster the deploy checks the address on `jnet0` before
rewriting k3s configuration, then waits for the new InternalIP and a response
from the kubelet. The gateway starts Tailscale enrolment and policy updates after local HTTPS
responds. A failed enrolment still fails the update, leaving ingress running.
Check the node InternalIP, HTTPS through Xray, kubelet logs, pod DNS, source
IPs and NetworkPolicy across nodes. Test a cold boot with agents offline
before relying on local ingress for enrolment. To roll back, restore
`prepare` with tailscaled connected and redeploy. The node IP change restarts
k3s in either direction. Keep public SSH available throughout.

### Checking gateway independence

Xray forwards public HTTPS to Traefik on loopback. Traefik gets the local
management endpoint from Kubernetes. All three pods use the gateway kubelet's
resolver file so ACME and external lookups work even if CoreDNS is on an
offline agent. Keep cluster-only DNS names out of this startup path.

Run `mise run netbird:check-bootstrap` from outside the cluster. It checks the
gateway address, API route, local pods and endpoints, then verifies TLS and
OIDC discovery by public DNS and by the gateway IPv4 address. A passing check
on a running cluster cannot prove boot order.

For a cold boot drill, use a disposable gateway with its own public endpoint
and set `KUBE_CONTEXT` and `NETBIRD_HOST` accordingly, or use an approved
maintenance window. Keep
public SSH available, leave agents offline and prevent both mesh clients from
starting before reboot. Verify the boot ID changed. Run
`mise run netbird:check-bootstrap --isolated` before restoring clients.
This also requires absent mesh interfaces and Default DNS on all three pods.
Restore gateway clients first, then agents. Run `mise run netbird:check-mesh`
for marked route lookups and full-size IPv4 pings over wt0. While Tailscale
carries production routes, rerun `mise run netbird:probe` and
`mise run k3s:check-gateway`. These checks never stop services or change routes.

## NetBird

The combined server and dashboard share one pod on sympathy. Xray forwards
`bird.blit.cc` to Traefik. Management and signal use h2c upstream, while the
dashboard, embedded OIDC provider and WebSocket relay use HTTP behind TLS.
STUN reaches the pod directly on UDP 3479 because Hysteria uses 3478.
Neither remote node is required. Tailscale still carries the node and pod routes.

Run `mise run netbird:credentials seed` once with 1Password unlocked.
It adds the server keys, owner password and bcrypt hash to the `pulumi` item
in `JARITANET`. The keys survive destruction of the stack. Restore missing
fields from item history before redeploying an existing mesh.

Pulumi mounts the server configuration as a read-only Kubernetes Secret.
NetBird's embedded identity provider creates `jc@blit.cc` from the hash.
Traefik excludes `/api/setup` and its descendants while allowing
`/api/setup-keys`. CI syncs the managed Login in `JARITANET-LOGINS` after
deployment. NetBird reapplies the configured hash on restart. Rotate with
`mise run netbird:credentials rotate-owner` and redeploy. A password set
in the dashboard lasts only until the server restarts.

After deployment, check `kubectl -n jaritanet rollout status deployment/netbird`
and `curl -fsS https://bird.blit.cc/api/instance` (expect `setup_required` false).
Check the issuer at `https://bird.blit.cc/oauth2/.well-known/openid-configuration`.
Test login, gRPC, STUN and forced relay with isolated peers before migration.

### NetBird client startup

Pulumi sends `packages/infra/scripts/install-netbird.sh` to the public
hosts. The seed can run the same installer on lady. GitHub Actions has no
SSH path to lady. Her first enrolment currently needs an operator with LAN
access after management is ready. An unattended remote reinstall needs
a private bootstrap credential distributed before the host goes offsite.

The existing CIDATA drive supplies cloud-init configuration to an Ubuntu
cloud image already on the internal disk. It cannot install a blank PC.
A joining seed contains the Tailscale auth key and the k3s **server**
token in plaintext. Keep it under physical control. For shipping, provision
and enrol the machine locally and remove the seed. A future remote installer
should obtain an expiring k3s agent bootstrap token and one-use NetBird
key at activation time. Never distribute the server token on mailed media.

An installed binary alone waits for enrolment. Once enrolled, the enabled
native service keeps its own identity and retries transient failures while
sympathy brings up local k3s, Cilium, ingress and management. The setup key
is spent. A new empty management database can reject that identity and
leave the client waiting for login. Restore the database before exposing
a rebuilt controller to peers or issue new one-use keys. The five server
secrets in 1Password alone do not restore peer registrations.

### Parallel NetBird enrolment

Keep this phase host-only. On all three nodes the native nftables
`ip filter ts-input` chain drops sources in `100.64.0.0/10` arriving outside
`tailscale0` after earlier exceptions. The initial NetBird `100.91.0.0/16`
falls inside it. The drop counters were zero before server enrolment.
Keep those rules intact.

The candidate `10.91.0.0/16` was clear of all three hosts' IPv4 routes, the
two peers' reported interfaces, local Docker networks, the sing-box TUN,
pods, services and jnet0. Recheck before changing it, especially on roaming
devices. Xray blocks private destinations and sing-box selects the tailnet
for CGNAT. Existing profiles cannot provide access to this new range.
Keep testing with the native clients.

NetBird 0.85.2 accepts private IPv4 prefixes down to /28 subject to capacity.
[Changing the range](https://github.com/netbirdio/netbird/blob/v0.85.2/management/server/account.go)
reallocates existing peer addresses. Changing it back can assign different
IPs again. Plan a maintenance window and obtain approval before renumbering.

1. With management healthy, create an expiring admin PAT in the dashboard
   and store it as the credential of a 1Password API Credential item
   `Private/Jaritanet NetBird API`. Run `mise run netbird:hosts audit`.
   The [official Terraform provider](https://registry.terraform.io/providers/netbirdio/netbird/latest/docs)
   also needs a token. Keep this bootstrap outside the gateway update so
   a missing account or token cannot block recovery. The task only needs
   the personal session. Revoke the PAT after the rollout.
2. Run `mise run netbird:probe` and `mise run k3s:check-gateway`.
   Take a verified backup as below before changing the account. In the
   dashboard set the range to `10.91.0.0/16`, reconnect both devices and
   audit again. Verify both IPs and identify each peer by ID.
3. Run `mise run netbird:hosts prepare <laptop-id> <phone-id>`. This creates
   missing groups and policies. Inspect membership and rules before disabling
   Default in the dashboard. Retain all protocols between the two personal
   devices and only ICMP between servers. See [NetBird access](netbird-access.md) for the separate Mac policies.
   Run `mise run netbird:hosts check`. Resolve drift explicitly. Leave route
   distribution, DNS changes and setup keys off.
4. Pulumi stages sympathy and kratt via `netbirdHosts` in `stack.ts`.
   For fresh lady use `SEED_NETBIRD=1 mise run seed …`.
   On existing lady pipe `packages/infra/scripts/install-netbird.sh` into
   `ssh jc@lady sudo -n sh -s` over a verified LAN connection. Staging
   installs the pinned binary and helper without starting either. No key
   goes on the seed. Verify the SSH host key and passwordless sudo first.
5. Run `mise run netbird:hosts enrol sympathy root@<gateway-ip>`, then
   `mise run netbird:hosts check`, `mise run netbird:probe` and
   `mise run k3s:check-gateway`. Repeat with kratt and lady using their own
   SSH destinations. Each key expires in ten minutes, joins only the server
   group and is revoked after SSH returns. A key is a bearer credential,
   so check the destination and newly registered identity. Never retry
   without inspecting partial enrolment. Back up again after enrolment.
6. On each host check `netbird status -d`, `ip -4 rule` and
   `ip -4 route show table all`. Ping each other server's new IP with
   `ping -I wt0` in both directions. Check TCP 22 is denied and verify
   isolation from the phone and SSH from the operator Mac. Record direct and relayed paths. Test
   forced relay on disposable peers before changing any production routes.

To roll back one host, use its existing SSH path, run `netbird down` and
`systemctl disable --now netbird.service`, then remove its peer and any
unused key in management. Remove the staging selection. Rerun both routing
checks. Only restore Default once all servers and setup keys are gone.
Restore the verified snapshot if the original peer assignments are needed.

NetBird's [Linux routing code](https://github.com/netbirdio/netbird/blob/v0.85.2/client/internal/routemanager/systemops/systemops_linux.go)
can consult main without its default at priority 105 and table 7120 at 110
except for control mark `0x1bd00`. Both precede 5207–5209. Verify actual
rules with client routes disabled. Do not copy the table 52 workaround or
publish duplicate routes. For a later isolated test use Network Routes
between cluster peers only. [Unmasqueraded reciprocal routes](https://docs.netbird.io/manage/network-routes/access-control)
allow unrestricted site-to-site traffic. Enforce source bounds at the host
and test Cilium ingress and egress denies, pod source IP, DNS, MTU and
kubelet reachability on a disjoint test range before transferring any /24.

### NetBird recovery

The gateway stores NetBird data in `/var/lib/jaritanet/netbird`. A snapshot
includes the database key fingerprint. Restore checks it against the deployed
Secret before stopping NetBird. Keep the matching 1Password fields.

Use a personal 1Password session and the public SSH address. Both commands
briefly stop NetBird. Run them outside a Pulumi deployment while Tailscale
and SSH are available. Back up before destroying sympathy and after changes
to access or enrolment. Backups are manual.

```sh
mise run netbird:state backup <gateway-ip> --vault Private
mise run netbird:state restore <gateway-ip> <document-id> --vault Private
```

Backup reads the document back to verify it. Restore on a rebuilt gateway
after the Deployment exists and before adding peers. It stages the snapshot,
checks the database files and keeps the previous directory alongside it.
Check the rollout, sign in with the managed credentials and verify the peer
and policy lists. If the restored mesh fails, stop the Deployment and move the
saved directory back before restarting. Without a backup a fresh stack starts
an empty mesh. Test recovery before moving cluster routes.

## Where the gateway's daemons run

With `gateway.k3s` the cluster runs on the gateway itself, so Xray, Hysteria2
and unbound are DaemonSets in it rather than systemd units installed over SSH.
The daemons and their configuration are unchanged; what changes is who starts
them and where their secrets come from.

tailscaled runs on the host so the mesh can carry traffic for the cluster.

All three are `hostNetwork`, and that is a requirement rather than a
convenience. Xray must own the host's real `:443` and see real client source
addresses, and its `dest` is `127.0.0.1:8443` — Traefik's `hostPort`, which only
means Traefik from inside the host's namespace. unbound answers `127.0.0.1:53`
for clients dialling that loopback *through* the tunnel.

That is also why they are **DaemonSets**. With `hostNetwork` two replicas can
never coexist on a node — they would collide on the same ports — so "exactly one
per matching node" is the shape, and the primitive enforces it instead of a
Deployment's update strategy working around it. The update strategy still
matters for the same reason: `maxUnavailable: 1` with `maxSurge: 0` (the
DaemonSet default, written out because it is load-bearing) deletes the old pod
before creating its replacement, which is the only order that can succeed on an
exclusive port. Traefik sat 20 days on a stale pod for getting this wrong.

They select on the `jaritanet.radiosilence.dev/vpn-entry` node label rather than a
hostname, so serving an entry is a property of a node. `lady` joining the
cluster does not make it a VPN entry, and making an edge one later is a label
rather than another module. The gateway is labelled after k3s comes up, by a
`NodePatch` over the cluster's API, with force enabled so a later deploy can
restore the entry label if it changes.

The key is `VPN_ENTRY_LABEL`, read once, then passed to both that patch and
every DaemonSet's `nodeSelector` — as a required argument,
so the compiler rejects a call site that omits it. That is deliberate: the two
must agree exactly, and a selector matching no node schedules nothing while the
cluster reports perfectly healthy. The prefix is a subdomain we actually own;
Kubernetes never resolves it, but a label key naming a domain belonging to
somebody else is a claim we have no right to make.

Two things they need from the node rather than from their own spec, both because
`hostNetwork` means the node's networking is theirs: BBR and `fq`, and
`net.core.rmem_max`/`wmem_max` at 16MB. quic-go asks Hysteria2's UDP socket for
a multi-megabyte receive buffer and the kernel silently caps it at `rmem_max`,
which Ubuntu ships at 208KB — the symptom is dropped datagrams under load and a
warning on the connection path, not at start-up. Both live in
`createNetworkTuning`, which asserts the values took rather than only writing
the file.

Hysteria2's QUIC `maxIdleTimeout` is 60s on every server, against upstream's
30s. A connection ends when it hears nothing for the lower of the two peers'
values, so the server's default capped any client asking for longer; a WAN that
stalls for half a minute, common on shared Wi-Fi, then cut every transfer in
flight. sbr asks for 60s by default.

The REALITY keypair, its shortId, every client UUID, the hy2 obfs and per-admin
passwords and the hy2 self-signed cert are all generated by Pulumi and mounted
from a Secret. Previously they were minted on the box and the public half read
back over SSH, which is stronger in one respect — the private key existed only
on the machine using it — and impossible in a container that can be rescheduled
or rebuilt. The REALITY key is *derived* from a stored 32-byte seed rather than
generated per run (`realityKeypair`), or every deploy would replace the inbound
and invalidate every client profile.

Migrating the one gateway that had been provisioned the old way was done by
hand, and deliberately left no code behind. A teardown resource existed briefly
and was removed: with `gateway.k3s` set nothing installs those daemons any more,
so a rebuilt box never has them, and Pulumi cannot observe a box drifting back —
a remote command is fire-and-forget — so it guaranteed nothing while still being
able to fail on every deploy. It also delegated removal to two vendor uninstall
scripts, one of which quietly declined, which is how it took the transports down
without putting their replacements up.

The lesson worth keeping is the assertion it carried rather than the resource:
the failure being guarded against is invisible from `kubectl`, because a pod
that loses a port race still reports `Running` while a surviving host daemon
serves the traffic. If a transport ever looks healthy and behaves wrongly, check
which cgroup owns the socket before anything else.

Edges keep the SSH path: they have no cluster, and one box per location running
two daemons is not worth a control plane.

## Why the kubeconfig is read separately from the install

The Kubernetes provider is configured from the gateway's kubeconfig, and Pulumi
replaces a provider whose configuration changed — along with every resource
created through it. That is Cilium, every Service, IngressRoute, NetworkPolicy
and PersistentVolume, including the CNI the cluster needs in order to come back.

So the provider's configuration must not move for reasons that have nothing to
do with the credentials. Taking the kubeconfig from the installer's stdout meant
it did: the installer's output *was* the credential, so any edit to its command
line regenerated it, and an ordinary flag change was indistinguishable from a
cluster rebuild — visible only as a long list of ordinary-looking replacements
in a preview nobody reads that closely.

The kubeconfig is therefore its own `command.remote`, triggered on the server
rather than on the installer. A new server is what mints new credentials: the
installer preserves `/var/lib/rancher/k3s`, so the cluster CA survives any
number of reinstalls on the same box. Rotating it some other way means bumping
the tag in that command's triggers, and the cascade that follows is then the
real thing rather than noise.

Two changes still legitimately replace the provider, and both mean the
credentials genuinely moved: replacing the server, and switching `apiHost`
between the tailnet name and the public IP.

## Keeping k3s current on nodes nothing can reach

The gateway's k3s is installed over SSH, so its version follows `k3s.version`
in `stack.ts`. A node joined from a cloud-init seed, such as `lady`, is
installed once and then managed by nothing: Pulumi has no connection to it,
cannot learn what it is running, and has no mechanism that would ever move it.
Left alone it sits on whatever was current the day it was flashed, indefinitely,
inside a cluster whose control plane keeps advancing.

Rancher's **system-upgrade-controller** closes that without needing a route to
the box. It watches `Plan` CRDs and schedules a privileged Job on each matching
node that enters the host's namespace, replaces `/usr/local/bin/k3s` and
restarts the unit — so reach is a consequence of cluster membership. That is
what makes it fit here rather than the obvious alternative of another
`command.remote`. A remote command needs a connection, and a connection is
exactly what a seeded node does not have: Pulumi did not create it, holds no key
for it, and has no address to reach it at. Break-glass SSH does not help — it
installs a key on boxes Pulumi already connects to, which is the set that never
had the problem.

Two plans, since servers and agents cannot move together: the agent plan's
`prepare` step blocks on the server plan finishing, which is the order
Kubernetes' version skew policy requires. The server plan **cordons rather than
drains**. The gateway is the only server, so draining it means evicting every
workload to nowhere; cordoning takes it out of scheduling while the unit
restarts and leaves running pods alone. The API is genuinely unavailable for
that restart. Nothing in the data path depends on it — the transports are
DaemonSet pods, which neither cordon nor drain evicts, and Traefik holds its
`hostPort` throughout — so the window costs a deploy that happens to overlap it,
not traffic.

Patches are automated and minors are not. `.github/tracked-versions.yml`
follows k3s and Cilium within their current minors (`tagPrefix`), because a
patch carries fixes and nothing that changes the pairing, and a patch left
behind is how Cilium 1.20.0 met a kernel whose verifier rejected its feature
probe. A minor changes the thing every other entry is deployed onto and must
pair with the other's, so it moves by hand: the pin in `infra/src/versions.ts`
and the entry's `tagPrefix` together. What is also automated is *arrival*. `k3s.version` stays one
value driving both a fresh install and the rolling upgrade of everything already
running, so a bump is a deliberate PR that reaches the whole fleet rather than
only the node Pulumi happened to install.

Cilium does not ride along: it is a Helm release Pulumi manages, so the two
versions share a config file and nothing else.

- `k3s.version` → Plan → nodes
- `k3s.ciliumVersion` → Helm release → cluster

Two paths, one required pairing, and no component positioned to notice they
disagree — the failure being a cluster that comes up looking healthy and moves
no packets. So `CILIUM_K8S_SUPPORT` encodes Cilium's e2e-tested Kubernetes range
per minor and `K3sConfSchema` asserts it while parsing, which makes a half-bump
a red preview before a single resource is touched. Same reasoning as
`VPN_ENTRY_LABEL` being required rather than defaulted: when the healthy-looking
failure is the expensive one, the config surface is where to catch it.

An unknown Cilium minor fails rather than passes. A table that silently accepts
anything it has not heard of stops being a table.

Writing the table found a pin already outside it, by one Cilium minor, having
drifted there from a comment that had gone stale. Untested rather than broken,
and working — which is why a comment could not have caught it and why the check
is worth the file.

## Two resolvers, and why they cannot be one

unbound and coredns both answer DNS on this box and are not redundant, because
their consumers want opposite things.

**unbound serves VPN clients.** Their profile points DNS at `127.0.0.1:53` with
a detour through the tunnel, so the query arrives at the *gateway's* loopback:
nothing on the local network sees it, and unbound forwards upstream to
Cloudflare over DoT, trusting only the roots that issue Cloudflare's resolver
certificate (see Trust anchors below). No lookup is ever in the clear, at
either end. It also
caches with prefetch and serve-expired, so a client miss is answered from a
warm, Germany-local cache in one tunnel RTT rather than a fresh recursion from
wherever the client is. Xray resolves destinations through it too, which is what
`domainStrategy: IPIfNonMatch` needs.

**coredns serves pods**, resolving Services and forwarding the rest to 1.1.1.1.

Pointing clients at coredns would break both properties at once: upstream DNS
would leave the box in plaintext, and client lookups would be answered against
the cluster's search domains — so a user's request could resolve to an internal
Service address and be routed into the cluster. unbound costs 13Mi to keep them
apart.

coredns needs `--resolv-conf` pointed somewhere real. Left alone, k3s hands it
the host's `/etc/resolv.conf`, which on Ubuntu is systemd-resolved's stub at
`127.0.0.53` — an address that means *the pod itself* inside coredns's network
namespace, where nothing is listening. Every external name then returns SERVFAIL
and no pod can reach the internet, while the VPN keeps working perfectly, since
its transports never resolve anything.

## How `:443` is multiplexed

TCP and UDP `:443` are independent, so Hysteria2 (UDP) and Xray (TCP) never
collide. The interesting logic is on the TCP side, where Xray owns the port and
REALITY decides per-connection whether it's a proxy client or cover traffic.

```mermaid
flowchart TD
    IN["inbound :443"] --> PROTO{"UDP or TCP?"}
    PROTO -->|UDP| HY["Hysteria2<br/>auth + Salamander deobfs"] --> OUT["freedom -> internet"]
    PROTO -->|TCP| XR["Xray REALITY handshake"]
    XR --> MATCH{"valid VLESS<br/>uuid + shortId?"}
    MATCH -->|yes| OUT
    MATCH -->|"no / active probe"| DEST["dest = 127.0.0.1:8443"]
    DEST --> TR["Traefik TLS + route"] --> SVC["service"]
```

A censor's active probe lands in the `no` branch: it gets a real TLS session to
the real service, indistinguishable from any other visitor. That's what makes
REALITY hard to fingerprint. The certificate it sees is only a matching one for
a server name Traefik serves itself, which is why the first REALITY name is
`koan.rocks` (see Hardening notes); a probe sending a borrowed name gets
Traefik's default certificate.

The same fallback is what lets a CDN reach the origin: Cloudflare connects to
`:443` with the CDN hostname as its SNI, REALITY does not accept that name, and
the connection lands at Traefik like any visitor's.

## CDN-fronted XHTTP

Every entry above shares one address, so blocking that address ends all of
them; the threat model's answer is an entry that reaches the box through a CDN,
whose edge addresses a censor cannot block without blocking a large share of
the web. The package leaves it off; `gateway.xray.xhttp.hostname` in
`packages/infra/src/stack.ts` turns it on, and the gateway runs it at
`upload.dither.win`:

```
client -> Cloudflare edge (TLS, Cloudflare's certificate)
       -> origin :443 -> Xray REALITY (SNI not accepted, falls back)
       -> Traefik (TLS, Let's Encrypt certificate for the hostname)
       -> secret path -> Xray VLESS + XHTTP inbound on :10443
```

What that deploys: a second VLESS inbound in the Xray pod, with XHTTP in
`packet-up` mode on a random path held in Pulumi state, listening on the node
(the Hetzner firewall keeps the port off the internet); a Service and an
IngressRoute sending that hostname and path to it; and a **proxied** Cloudflare
record for the hostname. Every entry node's Xray pod matches the Service, and
only the gateway's listens on the port, so the Service is
`internalTrafficPolicy: Local` and the route sets Traefik's `nativeLB`. Without
`nativeLB`, Traefik balances over the endpoints itself, ignoring that policy:
once kratt joined the cluster, every other request went to kratt and failed
with a 502, which broke this entry. Users and guest
rules are those of the REALITY inbound, since it is the same Xray.

The client side is not sing-box. `xhttp` is an sbr transport that sing-box
lacks, and a sing-box core rejects a profile containing it, so the profile
every device fetches never carries it. Instead each user gets a second profile,
`buildProfile(..., "sbr")`, at its own path. Telegram announces only that link,
as `<name>.sbr`: a device subscribed to the plain link never sees the XHTTP
leaves, and since sbr sends no `User-Agent`, the server cannot pick the variant
for it. The plain profile is still served, so an existing sing-box subscription
keeps working, but it is no longer announced. The sbr profile holds
every leaf of the ordinary profile plus `xhttp-<node>-2053` on each node (see
"XHTTP over REALITY") and `xhttp-sympathy`, last in the urltest because it is
the slowest path. With more than one node the leaves sit inside each node's
group in `entry-select`, not at its top level. The CDN leaf's server
is the CDN hostname, resolved by the network's own resolver (`local`), since
every other resolver in the profile needs the tunnel. `singbox.core.test.ts` tests only
the sing-box profile.

To enable it:

1. Pick a new hostname in one of the configured zones that no service uses (the
   deploy refuses one that does). Like the REALITY name, it is what a filter
   rates, so not a name under `blit.cc`.
2. Set `xhttp: { hostname: "<it>" }` under `gateway.xray`. The deploy makes the
   record proxied (orange cloud); nothing else in the zone changes.
3. In Cloudflare, set the zone's SSL/TLS mode to **Full (strict)**, or scope it
   to that hostname with a configuration rule. Cloudflare then verifies
   Traefik's Let's Encrypt certificate rather than trusting whatever answers.
   Flexible would send the tunnel to the origin over plain HTTP. dither.win
   needs no change: `createCdnCache` already sets its zone to strict.
4. Leave REALITY's `limitFallbackUpload` and `limitFallbackDownload` unset, or
   set them well above the tunnel's throughput: every byte of this entry
   arrives through REALITY's fallback.

What it costs, plainly. Cloudflare terminates TLS, so it sees each client's IP
address, when and how much they send, the hostname, the secret path and every
HTTP header. VLESS has no encryption of its own: inside that TLS session the
VLESS header (with the user's UUID) and the tunnelled bytes are in the clear to
Cloudflare. Traffic the user's app already encrypts (HTTPS, most apps) stays
encrypted; anything plaintext inside the tunnel, such as DNS to the gateway
cache or plain HTTP, is readable by Cloudflare. Cloudflare's addresses are not
blocked in China, but on some Chinese ISPs connections to them are throttled
or degraded, so expect this entry to be slow there and to be a fallback rather
than a daily driver.

## dïther behind Cloudflare's cache

dïther's share links are what get posted somewhere busy, and a burst on one
image is a burst on one file. Its domain is a proxied record, so the burst is
answered from Cloudflare's cache. Smart Tiered Cache sends each edge's miss to
an upper-tier location, so the origin sees a few requests per expiry rather
than one per edge location. dïther decides what is cached through `Cache-Control`
(public pages for a minute, public files for ten minutes, anything signed in
or private never), and the zone's one cache rule (`createCdnCache` in
@jaritanet/dns) follows those headers and passes through anything without
one. The zone verifies the origin's Let's Encrypt certificate (`ssl: strict`).
Cloudflare reaches the origin the same way as for the XHTTP entry, through
REALITY's fallback.

Video files are left out of the cache rule and always come from the origin,
since Cloudflare's terms reserve caching video for its paid products.

Behind the CDN every connection comes from a Cloudflare address. Traefik does
not trust `X-Forwarded-For` from Cloudflare's ranges: the entrypoint is
shared, and any Cloudflare customer's Worker connects from those ranges with
whatever headers it likes, which would let it claim any client address to
every service. So dïther's rate and in-flight limits count by the edge's
address, which is enough since only cache misses and the signed-in app reach
the origin, and dïther finds the visitor in `CF-Connecting-IP`, which it reads
only when the connection came from Cloudflare's ranges.

## Transport protocols

Neither egress transport is WireGuard or OpenVPN — both of those carry fixed,
trivially-classified signatures. These are chosen specifically to *not* look
like a VPN.

| Transport | Wire | DPI stance | Role |
|---|---|---|---|
| **Hysteria2** | QUIC over UDP/443, /3478 and /4500, and hopping across UDP/50000–59999, + Salamander obfs | Defeats protocol fingerprinting; still high-entropy UDP, so vulnerable to "unclassified UDP" heuristics and UDP-hostile networks | Daily driver — fast, loss-tolerant |
| **VLESS-Vision-REALITY** | TCP/443, /2083 and /2096, mimics a real TLS 1.3 session | Strong — passes as genuine HTTPS, survives active probing | Fallback for UDP-blocked / censored networks |
| **VLESS-XHTTP-REALITY** | TCP/2053, the same REALITY identity carrying multiplexed, padded HTTP/2 | As REALITY, plus fewer handshakes and blurred inner-handshake shapes | sbr profiles only; for networks policing parallel connections or classifying TLS-in-TLS |

**Why hy2 listens on two ports.** No single UDP port survives every network,
and the two failure modes are mirror images. Any FortiGate doing TLS inspection
blocks QUIC on `udp/443` as a matter of course — it cannot deep-inspect QUIC, so
it kills it to force browsers back to TCP TLS it *can* inspect. Measured on a
filtered pub network: `udp/443` handshakes hang, while STUN to `udp/3478` and
`udp/19302` both answer, so UDP egress itself was never the problem.

The alternates are chosen as ports a restrictive network must permit *on
purpose*, not ones it forgot about — an allowlist is what we're up against, so
an obscure port is worth nothing. `3478` is STUN, open anywhere WhatsApp and
Teams calls work; `4500` is IPsec NAT-T, open anywhere staff VPNs work. The
places that block VoIP to stop those calls (Egypt, UAE, Saudi) invert it
exactly: `3478` dies first and `443` lives. Serving all three and letting the
client's urltest find the survivor beats betting on any one of them. Keep the
list short — each port is another probe on every switch and another row in the
picker. Each port is its own hysteria process — a container on the gateway, a
`hysteria-server@` instance on an edge — so each port fails independently.
Alt ports are `gateway.hysteria.altPorts` (same key on an edge).

**Port hopping, beside the fixed ports.** `gateway.hysteria.hop` is a UDP range
(50000–59999) that each entry node redirects to the 443 process with an
nftables table of its own (`createUdpPortHop`), loaded by a unit at boot so no
other rule writer can flush it. The client's `hy2-<node>-hop` leaf moves its one
QUIC connection to a random port in the range after a random 15 to 45 s, since
hopping on a fixed period is a pattern of its own; QUIC's connection
migration carries every stream across, so nothing inside notices. A block or
residual block keyed on one destination port (the GFW's QUIC one is) loses the
flow instead of killing it. The range is clear of the exits' 20000–29999 and of
tailscaled's 41641, and the tailnet interface is exempt, since tailscaled binds
ports in the range there. Only the gateway's cloud firewall needs it opened; a
host firewall sees the redirected port.

**REALITY on more than 443.** `xray.altPorts` (2083 and 2096, Cloudflare's
alternative HTTPS ports) are the same inbound on further TCP ports, for a block
aimed at TCP/443 alone: the GFW reset every TCP/443 flow for 74 minutes on
2025-08-20, and Russia's REALITY policing has been per port. The profile offers
the first server name on each, as `reality-<node>-<name>-<port>`, so the picker
grows by a port, not by every name times every port.

**XHTTP over REALITY.** `xray.xhttpRealityPort` (2053, another of
Cloudflare's alternative HTTPS ports) adds a VLESS inbound on XHTTP with the
Vision inbound's REALITY keys, names and users. Vision cannot be multiplexed, so
every application connection through it is a handshake to the node and an
inner TLS handshake whose packet sizes show through: Russia's 2026 rules count
the first, and TLS-in-TLS classifiers (Xue et al., USENIX Security 2024) key on
the second. XHTTP carries many connections over a few long-lived HTTP/2 ones and
pads its requests by default; how long a connection is reused is the client's
XMUX setting, which sbr takes from Xray's defaults and varies per connection.
Multiplexing is the countermeasure that paper found most effective.
It costs Vision's splice and moves about half of Vision's throughput, so the
profile lists it after the Vision leaves. That order is what decides: sbr's
urltest walks members in order and lets a later one take over only when it
measures more than `tolerance` (100 ms) faster. Its pooled connections are
retired after 300 s idle, shorter than the 10-minute probe interval, so its
probe pays a full handshake like Vision's, and in practice it carries traffic
when the leaves before it fail or are demoted. Only the sbr profile carries it
(`xhttp-<node>-2053`), for the reason given under "CDN-fronted XHTTP". The path
is a constant, since REALITY already turns away anyone without the key.

**Why REALITY is slow on lossy links:** it's TCP, and tunnelled app traffic is
mostly TCP, so you stack TCP-in-TCP. Two retransmit + congestion loops fight
each other and back off exponentially on packet loss — the classic TCP
meltdown, plus single-stream head-of-line blocking. Hysteria2 sidesteps both:
QUIC does per-stream loss recovery and treats loss as loss rather than
congestion, so it stays smooth where REALITY crawls. This is a property of the
transports, not a misconfiguration.

**Network expectations:**

- Normal ISPs, mobile, home broadband → hy2 works, fast.
- Hotel / guest / captive-portal wifi → UDP is often blocked or throttled;
  expect frequent fallback to REALITY.
- State censorship (Egypt-tier) → high-entropy UDP is a throttle target; REALITY
  (looks like plain HTTPS) is the more reliable survivor.
- GFW-tier → UDP largely dead; REALITY is what gets through.

The client's `auto` group (urltest) picks whichever is healthy, so a device
degrades gracefully from fast-hy2 to slow-but-alive REALITY without manual
intervention.

**What counts as healthy.** The urltests fetch a file of more than 64 KiB
(`PROBE_URL` in `singbox.ts`). sing-box asks for its headers, which times the
path and shows that it opens. sbr then reads the first 64 KiB through each
member as well. The common censor's freeze, Russia's after about 25 packets,
lets a handshake and a `204` through and stops what follows, so a member that
stops partway is left out until it passes again.

The file is on Google's CDN and on none of the entries. Both clients move only
to a member whose probe succeeded, so a file on the gateway would have a dead
gateway fail kratt's probes too, which is the one failure kratt is there for,
and the distance between them would count against kratt's delays. CI checks that
the file is still there and still large enough, since on a device the only sign
would be a freeze that went unnoticed.

## Client routing (sing-box)

One combined profile carries both transports and DNS handling, behind the two
selectors: **`entry-select`** (how you reach the gateway) and **`exit-select`**
(where you egress). They compose freely — every exit detours through
`entry-select`, so any entry reaches any exit. The client runs **no WireGuard**;
the tailnet hop happens on the gateway (see below).

```mermaid
flowchart TD
    APP["app traffic"] --> SNIFF["sniff"]
    SNIFF --> DNSQ{"port 53?"}
    DNSQ -->|yes| HIJACK["hijack-dns"]
    HIJACK --> RES{"*.ts.net?"}
    RES -->|yes| TSDNS["ts-dns → 100.100.100.100<br/>(detour entry-select)"]
    RES -->|no| GW["gw-cache → gateway unbound<br/>(127.0.0.1:53, detour entry-select)"]
    DNSQ -->|no| TN{"100.x tailnet?"}
    TN -->|yes| ENTRY["entry-select<br/>gateway → tailscale relay"]
    TN -->|no| EXIT["exit-select"]
    EXIT --> ED["exit-direct → entry-select<br/>(egress at the gateway)"]
    EXIT --> EN["exit-&lt;name&gt;<br/>(ss to 100.x, detour entry-select)"]
```

Two route rules do the work: `100.x` → `entry-select` (tailnet egresses at the
gateway, never via an exit), and everything else → `final: exit-select`.
`hijack-dns` (after `sniff`) is load-bearing: without it, sing-box flings
port-53 queries out the tunnel as raw packets to a dead internal resolver;
nothing resolves and the client looks offline. With it, `*.ts.net` resolves via
`ts-dns` (the gateway's tailnet resolver) and everything else via `gw-cache`.

**DNS is built for latency, not just leak-safety.** Every resolver is pinned to
`entry-select`, so DNS egresses at the gateway and never inherits an exit hop —
even when `exit-select` points at an exit box. `gw-cache` is a plain-UDP server
at `127.0.0.1:53`; the client dials that loopback *at the gateway end* through
the tunnel, hitting an unbound caching forwarder on the gateway with prefetch +
serve-expired. So a client-cache miss is answered from a Germany-local, already-
warm cache in one tunnel RTT rather than a round trip to the upstream from
wherever the client happens to be. On top of that the client caches
aggressively: `dns.optimistic` serves an expired entry instantly and refreshes
it in the background (no lookup ever blocks on a stale hit), and `cache_file`
(`store_dns`) persists that cache across restarts — so a cold app launch
resolves recently-seen names from disk (~0ms).

Over REALITY that loopback dial only works because Xray is told to allow it.
Since Xray 26 the freedom outbound blackholes private and loopback destinations
for vless clients unless a `finalRules` entry matches first, so `gw-cache`
timed out there while working over Hysteria2. `FREEDOM_FINAL_RULES` (xray.ts)
allows `127.0.0.1:53` and the tailnet ranges the profile routes, and nothing
else; every other private address stays blocked, and guests are blackholed by
their routing rule before freedom is reached.

**No cleartext DNS anywhere in the chain.** The client↔gateway leg is plain UDP
but rides the encrypted tunnel (DoH's per-query TLS/HTTP2 framing would be
redundant there), and unbound forwards upstream to Cloudflare over DoT (:853), so
the gateway's own egress is encrypted too — Hetzner never sees a domain in the
clear. `cf-doh` (DoH → 1.1.1.1) stays in the profile as the manual-revert
resolver: sing-box does not auto-fail between DNS servers, so if the gateway
cache is ever down, flip `final` to it (also leak-safe, just no local cache).

## Tailnet over the tunnel (censorship-resistant `100.x`)

The gateway VPS is itself a tailnet member. Because hy2/reality are
connection-level proxies (not raw IP tunnels), a client flow to `100.x` arrives
at the VPS and the VPS *dials that address locally* — the OS routes it out
`tailscale0` to the home nodes over the mesh. So the VPS needs nothing but
membership: **no IP forwarding, no NAT, no subnet-router advertisement.**

```mermaid
flowchart LR
    DEV["device<br/>(hostile net)"] -->|"100.x over hy2/reality"| VPS["VPS<br/>tailscale member"]
    VPS -->|"dials 100.x over tailscale0"| HOME["tailnet peers"]
```

Why this beats a Tailscale-hostile censor: the only leg crossing the hostile
network is the obfuscated tunnel. The VPS↔tailnet leg (WireGuard + DERP + the
Tailscale control plane) happens from Germany, where none of it is blocked — the
censor never sees a Tailscale handshake.

Two profiles, one VPN slot (matters on iOS):

- **Native Tailscale app** — fast, direct peer-to-peer, full MagicDNS. Use on
  open networks. Dies where Tailscale is blocked.
- **This sing-box profile** — tailnet relayed through the VPS, obfuscated,
  survives censorship. Slower (relay hop + geography). Use when the native
  client can't connect.

The VPS joins with `tailscale up --accept-routes=false`: a peer advertising
routes must not swallow its default route, or the relay and every service riding
it go dark. As a cluster node it then accepts routes after all, to reach the
other nodes' pods (see Pod network over the tailnet); that is safe because
the policy approves routes only inside the pod network and only from the
cluster's tag.

On the gateway this runs as a pod, which means the tailnet goes with the
cluster. That is accepted rather than defended against: sshd on the public IP is
the way back in (see Break-glass SSH), so nothing is built to keep tailscale up
while k3s is down.

Node state lives in a Kubernetes Secret, not on the node's disk, so the identity
survives reprovisioning the box. The Secret is created empty by Pulumi and never
written by it again — RBAC cannot scope `create` to a resource name, so a
container minting its own would need create on every Secret in the namespace,
which is where the VPN credentials live. Creating it up front buys a Role that
names one object and grants get/update/patch on it. Pulumi ignores the contents
from then on; containerboot owns them.

The `tailnet.authKey` secret is an **OAuth client secret** (`tskey-client-…`, with
the `auth_keys` scope and the tag), not a raw auth key — raw keys cap at 90-day
expiry, OAuth secrets don't. OAuth-minted keys default to ephemeral, so the
`up` command forces `ephemeral=false` to keep the relay persistent.

A persistent device outlives the machine it was. A rebuilt gateway registers as
a new device while the old one still holds the hostname, so Tailscale names it
`<hostname>-1`, and `apiHost`, the kubeconfig and the k3s certificate name the
dead device. With `tailnet.oauth` set, the gateway therefore claims its name
once per box: it reads its own node id from tailscaled, deletes every other
device registered under the same hostname and tag through the Tailscale API,
and renames itself to the hostname, before k3s is configured. The old box does
not have to be reachable, and `tailscale up` is not re-run. Matching on the tag
as well as the hostname keeps a person's device that shares the name out of it.
Deleting and renaming need `devices:core` write on the OAuth client (see the
README); on a box that already holds its name the claim only reads, so a client
without write access fails only the deploy that rebuilds the gateway.

MagicDNS is best-effort here: `ts-dns` points at `100.100.100.100` detoured
through the tunnel, so the VPS resolves `*.ts.net` on the client's behalf. If a
sing-box version doesn't honour `detour` on a DNS server, fall back to raw
`100.x` IPs — and the native client covers names on open networks anyway.

The profile is generated and served entirely by Pulumi. `buildProfile`
(`modules/singbox.ts`) constructs the config as a TypeScript object
(`JSON.stringify`, so it cannot emit invalid JSON — no templating), and
`createProfileServer` (`modules/profiles.ts`) puts every user's profile into one
Secret as a path→body table, served by `serve-from-env` at
`<profile-host>/<slug>.json`.

The routing table *is* the content, which is the point: a rotated slug stops
existing rather than lingering as a file someone must remember to delete. It
replaced writing the same JSON over SSH to a file server, which needed a
specific machine to exist — the thing you cannot rely on while migrating.

Served from `radiosilence.dev` rather than `blit.cc` deliberately: FortiGuard
rated the latter "Other Adult Materials", so on a filtered network — precisely
where a VPN profile is wanted — a device could not fetch its own subscription.
(That rating has since been corrected on appeal. The domain split stays; being
one category-database mistake away from undeliverable profiles is not a
dependency worth keeping.)

## Edge nodes (multi-location)

Beyond the primary gateway, `edges` in `packages/infra/src/stack.ts` adds
standalone VPN boxes in other locations, each running hy2 + REALITY + a tailnet
relay and nothing else (no reverse proxy). Adding one is a change to that list:

```ts
export const edges = [
  { name: "helsinki", location: "hel1" },
  { name: "tallinn", host: "203.0.113.7" },
];
```

An edge without `host` is a Hetzner VPS made by the deploy, behind an hcloud
firewall. An edge with `host` is an Ubuntu or Debian box already running at another
provider: one whose network is not Hetzner's, so an address range blocked or
throttled as a whole (Russia's datacentre freeze lists Hetzner by name) does
not take every entry with it. The deploy reaches it as root with the gateway's
SSH key, so that public key has to be in the box's `authorized_keys` first,
usually pasted into the provider's order form; it is the gateway's
`gateway-ssh-key` in Pulumi state. Such a box gets a ufw firewall with the same
openings in place of the hcloud one, password login turned off, and keeps its
own kernel rather than the mainline one. It is not attached to Ubuntu Pro,
which Debian lacks and which would spend a seat on a box the stack does not own.

A box at another provider can also join the cluster as an entry node, which is
usually the better choice; see "Entry nodes" below. An edge stays outside the
cluster, so it cannot host an exit and reports to no metrics.

On the next deploy each edge is set up, gets a `<name>.<zone>` A record
(default zone `radiosilence.dev`), and joins the tailnet as `jaritanet-<name>`.
Every node (the gateway, the entry nodes and the edges) feeds Pulumi's
`buildProfile`, which renders a per-user profile with a **location picker**;
Pulumi writes each to the file server (change-detected by content hash) and
pushes each user's URL to Telegram (the sbr profile's, where there is one). So:
edit config, push, get a working URL.

With multiple gateways, `entry-select` becomes nested: it chooses `auto-all`
(fastest node anywhere) or a per-host group. Each host is its own selector
(`sympathy 🇩🇪`, `kratt 🇪🇪`, …) holding that node's `auto-<name>` and every
leaf under it, so you pick a location and can drill in to force one exact path.
The flag comes from the node's `country`; only the groups a human picks between
carry one, and leaf tags stay plain.

A leaf is named for the thing a hostile network blocks individually, which
differs by transport: hy2 varies by **port** (`hy2-<node>-443`, `-3478`,
`-4500`, and `-hop` across the range) since its SNI is cosmetic and never
reaches the wire, while REALITY varies by **SNI** (`reality-<node>-koan`,
`-bing`, …) on TCP/443, since the name it claims is the whole disguise, plus
the first name on each further port (`reality-<node>-koan-2083`). Tags carry the node prefix because
they must be globally unique; the grouping is what you navigate. (`exit-select`
— the egress axis — is separate; see below.)

**Why edges can use an external REALITY decoy** (unlike the gateway): an edge
fronts no site of its own, so there's no own-domain to break by forwarding
probe traffic away. `edge.reality` defaults to `www.microsoft.com` — a real,
universally-reachable TLS site — and is overridable per edge. The gateway must
keep `dest` pointed at its own backend to serve real visitors on the same
`:443`, so its default SNI is a name that backend really serves, and only its
fallback SNIs borrow untouchable names; see Hardening notes.

Every edge is also a tailnet member, so any of them relays `100.x` into the
mesh — the same censorship-resistant tailnet path works whichever location you
pick.

## Entry nodes (other providers, in the cluster)

An entry node is a VPN entry on a box at another provider that joins the
cluster as a k3s agent. `entryNodes` in `packages/infra/src/stack.ts` declares
them:

```ts
export const entryNodes = z.array(EntryNodeConfSchema).parse([
  {
    name: "kratt",
    host: "185.194.53.190",
    country: "EE",
    installed: "2026-11-30",
    site: {
      hostname: "queensheadstratford.london",
      redirect: "https://www.craftunionpubs.com/pubs/queens-head-stratford",
    },
  },
]);
```

`site` gives the node a website: a name of its own, whose visitors are
redirected elsewhere, served by a Traefik on the node
(`packages/vpn/src/entry-site.ts`) with its own Let's Encrypt certificate. It
listens on the node's loopback, where `reality.dest` can name it, and not
through the gateway's Traefik, since an entry node is there for when the gateway
cannot be reached. The certificate comes by the HTTP-01 challenge, so port 80 is
open and no Cloudflare token is kept on the box.

It exists for the reason an edge on another provider does: every other entry is
a Hetzner address, and censors block or throttle Hetzner's ranges as a whole.
Unlike an edge it is a node, so its transports are the cluster's own
DaemonSets, it can host an exit, its metrics reach Grafana, and the k3s upgrade
Plans reach it like any other agent.

The deploy reaches the box as root with the gateway's SSH key
(`gateway-ssh-key` in Pulumi state), which has to be in its `authorized_keys`
first, usually pasted into the provider's order form. Ubuntu or Debian. Over
SSH it:

- checks the distribution and installs what the vendor installers need;
- turns password login off, and puts up a ufw host firewall in place of a cloud
  one: 22, 443/tcp, 80/tcp on a node with a `site`, the Hysteria2 UDP ports and
  tailscaled's 41641/udp from anywhere; the tailnet interface and the pod and
  service ranges in full; and forwarding left open, because Cilium's legacy host
  routing sends every pod packet through the kernel's forward path. Neither the pod ranges nor new
  forwarded traffic are accepted on the public interface, where a packet
  claiming a pod address can only be spoofed;
- applies the gateway's network tuning, MPTCP off, the AppArmor stacking
  workaround (on Ubuntu's kernel), the journal cap and automatic patching with
  reboots, without Ubuntu Pro;
- stops any systemd Xray or Hysteria2 left by an earlier life as an edge, which
  would hold the ports the DaemonSets need;
- runs tailscaled under the gateway's tag, which is the tag whose podCIDR routes
  the policy approves, with `--accept-dns=false` so the box's own lookups do not
  go through MagicDNS;
- joins the k3s agent at the server's version, with the tailnet address as
  `node-ip`, `node-name` set (a provider names the box), 1.1.1.1 as the
  `resolv-conf` for `Default`-DNS pods, the token read off the server over the
  gateway's connection, and a node password held in Pulumi state. After that
  the agent upgrade Plan owns its k3s version, as for seeded nodes.

Then, over the Kubernetes API, it labels the node as an entry, and the Xray,
Hysteria2 and unbound DaemonSets land on it. An `exits` entry naming the node
puts ss-rust there too.

**Reserved by a taint.** `jaritanet.radiosilence.dev/vpn-only=true:NoSchedule`
keeps every workload off the box except the ones that tolerate it: the VPN
DaemonSets, Cilium, the tailnet DaemonSets, node-exporter, vmagent and the k3s
agent upgrade Plan. An untainted node with nothing requested on it is where the
scheduler puts the next unconstrained pod.

**One Xray, a config per node.** The Xray DaemonSet renders `<node>.json` for
each entry node into one Secret, and each pod reads the file named after the
node it runs on. The credentials (keypair, shortId, user UUIDs) are shared by
every entry, as Hysteria2's are; what differs is the identity. The gateway's
`dest` is its own Traefik and its first name koan.rocks; an entry node's `dest`
is an external site, `www.microsoft.com:443` by default, looked up through
1.1.1.1 on every handshake. Only names `dest` serves with its own certificate
pass an active probe; the others are borrowed on the gateway's terms. The CDN
entry stays on the gateway: its Service has `internalTrafficPolicy: Local`,
since Traefik runs only there.

**Rebuilding.** Reinstall the box at the provider, put the gateway's key back
and change `installed`. The deploy cannot see a reinstall at the same address,
so that date is what makes every step run again, and the Pulumi-held node
password is what lets the agent rejoin as the same node: k3s refuses a node
name presented with a different password. The tailnet address changes, so the
node's `exits` entry needs its new `server`. A Debian release upgrade is done
this way, not in place.

**When the gateway is down**, the pods already on an entry node keep serving;
the kubelet runs them without the API server. What stops is change: nothing new
is scheduled and no config reaches the node until the control plane is back.

## Egress exit nodes (selectable egress location)

Entry and egress are **independent axes**. Entry = which gateway you connect
through (`entry-select`). Egress = where your traffic leaves the internet
(`exit-select`): either **direct** (at the gateway) or via an **exit node** that
NATs out its own IP — e.g. the home cluster, egressing the residential IP.

**A residential exit is IPv4-only, by circumstance rather than choice**, and
this is worth knowing before the next one exists. The house has no IPv6 at all,
so v6 egress fails with *Network is unreachable* — no route, rather than a
blocked one. An application with a hardcoded IPv6 endpoint therefore fails
through such an exit and works on direct egress, which reads as "the VPN is
broken" and cost real debugging hours in July before the exit turned out to be
the variable. Telegram was the observed casualty.

Nothing in the cluster can fix that: dual-stack CNI would hand pods addresses
with nowhere to route. The alternatives are NAT64/DNS64 at the gateway or IPv6
from the ISP, and neither is worth it for an exit whose entire purpose is
presenting a residential **IPv4** address. Accepted deliberately — if something
you rely on breaks only through the exit, suspect this first.

An exit is an **ss-rust** server, as a `hostNetwork` DaemonSet
(`packages/vpn/src/exit.ts`) pinned to the machine whose address it presents.
Add one via the `exits` list in `packages/infra/src/stack.ts`:

```ts
export const exits = z.array(ExitConfSchema).parse([
  {
    name: "lady",
    country: "GB",
    node: "lady",
    server: "100.74.66.121",
  },
]);
```

```mermaid
flowchart LR
    DEV["device"] -->|"detour: entry-select (hy2/reality)"| GW["entry — gateway or edge"]
    GW -->|"tailnet — 100.x:&lt;port&gt;"| SS["ss-rust exit (hostNetwork, on lady)"]
    SS -->|"host stack, src = LAN → residential IP"| INET(("Internet"))
```

**`hostNetwork` is the mechanism, not a shortcut.** In the node's own namespace
the host stack picks the source address by routing, so no CNI masquerade sits in
the path and lady egresses her residential IPv4 (verified: default route
`via 192.168.50.1 dev eno1`, egress `168.199.77.151`). It is also what puts
`tailscale0` in the pod's namespace, so the port an entry dials is the node's
tailnet address rather than a ClusterIP the overlay would have to carry.

**The tailnet is the transport.** lady is behind NAT with nothing forwarded,
deliberately; every path to her is one she opened outbound. Her k3s node IP is
already her tailnet address, so this reuses a path that carries the cluster's
own node-to-node traffic. Every gateway and edge is a tailnet member, which is
why the client's `exit-<name>` outbound detours through **`entry-select`** rather
than pinning to the primary: the two axes are genuinely independent, and the
full entry × exit cross-product comes for free. (The predecessor pinned to the
primary only because that was the one node terminating the reverse tunnel.)

That membership is therefore load-bearing rather than optional. `createEdge`
gates tailscale on `tailnet.authKey`, and an entry without a tailnet reaches no
exit at all while the profile goes on offering every pair — so an `exits` list
with no `authKey` fails the preview instead.

**Every machine is an exit, and any entry composes with any exit.** An exit is
a `hostNetwork` DaemonSet, so it runs on cluster nodes: the gateway, the entry
nodes and lady are each listed, so entering by one and leaving by another is a
choice in the picker. Edges are standalone boxes with systemd transports that
never join, so they cannot host one; and a NATed home node can never be an
entry, which is fundamental rather than a gap. On a node reserved by the
`vpn-only` taint the exit tolerates it.

Each exit DaemonSet selects the kubelet's `kubernetes.io/hostname` label.
An absent host leaves the DaemonSet with no matching node. Kubernetes starts
the exit when the host joins, without an API patch or another deployment.
The client probes configured entries independently. A manually selected
exit stays pinned because changing it would change the public source address.

`server` is **pinned, not stable**. A tailnet address survives reboots but not a
re-registration — sympathy's moved from `100.69.78.57` to `100.78.67.16` in #238
when its identity left the DaemonSet's Secret for systemd state — and the
failure is quiet: the DaemonSet stays healthy, the profile stays valid, and the
entry dials an address nobody answers on. Read it with `tailscale ip -4` on
the exit. The gateway's Kubernetes InternalIP belongs to `jnet0` and remains
independent of its exit address.

No kernel IP forwarding anywhere — ss-rust owns both ends of each flow
(connection-level), so there's no return-path routing to misconfigure on a
remote box. That is also what makes an offline exit legible: `exit-select` is a
manual selector, so a human is the failover, and a dial that is refused or times
out at a named address is far easier to read than a handshake that succeeds and
then silently swallows packets. Topology is a pure function of the config lists,
expanded at `pulumi up`.

**Why not the alternatives.** A Tailscale exit node (`--advertise-exit-node`) is
a whole-device default-route override, so the gateway selecting it would send
*everything* out of the house — the exact failure `--accept-routes=false` exists
to prevent — and there is no per-flow selection, which is what an exit axis is.
Cilium's egress gateway is the k8s-native answer and leaves the pod alone, but
wants cluster-wide `bpf.masquerade`, resolves its egress IP once (a DHCP renewal
on the home LAN leaves it dropping), and black-holes traffic behind a successful
handshake when the gateway node is down. A hand-rolled WireGuard peer is a worse
tailnet: no DERP fallback, no NAT traversal, and its config lives on lady's disk
where Pulumi cannot reach it.

Throughput does not discriminate between any of these — a residential upstream
caps every one of them long before its own overhead does.

## mariastew's egress sits on neither axis

mariastew (`radiosilence/mariastew`) also opens outbound connections to the open
internet — a BitTorrent swarm, in its case — and it deliberately answers to
neither axis above. It has no entry to pick: it is a cluster workload, not a
sing-box client, so nothing about it touches Xray, Hysteria2 or `entry-select`.
And its `NetworkPolicy` sends that traffic straight out rather than through the
tailnet to an exit's ss-rust, which is a decision worth recording rather than
an omission — the shape looks, at a glance, like traffic that belongs on the
exit axis. Two reasons it doesn't: the traffic is indistinguishable from
ordinary home-network downloading, which is what it should look like — routing
it through an exit's IP would make it foreign traffic entering someone else's
swarm from a datacentre range, and those get tracker-blocked far more readily
than a residential one; and an exit's whole point is *selectable* egress
location, which buys nothing here since the pod already runs on the node
holding the disks it writes to — the same file-node label samba uses. Peers reach it on a fixed port the `mariastew-portmap` pod forwards from
the house router over UPnP, renewing on half the lease because IGD mappings
expire and do not survive a reboot. That pod is separate and host-network
because UPnP discovery is an SSDP multicast the pod network does not carry, so
placing a mapping means being on the LAN — and the pod holding write access to
the media library is not the one to lift out of its NetworkPolicy to get
there. Where the mapping cannot be placed aria2 falls back to dialling out
only, which costs download speed as well as seeding: clients rank peers they
cannot dial last when choking.

## Multi-user access (admin / guest)

The VPN is multi-tenant. The `vpnUsers` config value is one comma-separated
list where a trailing `+` marks an admin — `jc+,guest1` → `jc` admin, `guest1`
guest. `parseVpnUsers` turns it into `{name, role}[]`; unset falls back to a single
implicit owner-admin, so pre-RBAC deploys keep full access. Each user gets their
own credentials and their own sing-box profile at `<profile-host>/<slug>.json`
(slug derived from a Pulumi-generated base + name — deterministic, so a
subscription URL is stable across deploys, but unguessable without the base,
which rotates with `gateway.credentialRotation`).
Removing a user from `vpnUsers` and redeploying drops their route from the
table, so the URL 404s rather than serving revoked credentials, and their
identity disappears from Xray and hy2 — a hard revoke.

| | Admin | Guest |
|---|---|---|
| Reality (Xray) | ✅ | ✅ |
| Hysteria2 | ✅ | ❌ |
| Exits | all | none (direct egress only) |
| Tailnet `100.x` | ✅ | ❌ (blackholed) |

**Enforcement is server-side, not profile-shaped.** A guest could hand-edit
their profile JSON; the restrictions still hold because they live at the gateway:

- **Guests are reality-only by design** — and that's what makes the rest hard.
  Reality is their sole entry, and Xray tags each inbound flow with the client's
  `email` (= the user name, an arbitrary label, not an address), so rules can
  match on `"user"` — a genuine per-user dimension. hy2 has no equivalent: its
  ACL matches addresses, ports and protocols and never sees who authenticated,
  so giving guests hy2 would open an unpoliced door — hence they get none (no
  hy2 credential exists for them).
- **Identity + revocation** — one REALITY UUID per user in Xray's `clients`;
  admins additionally in hy2's `userpass` map. Drop the user → the credential
  vanishes → locked out. Since exits and tailnet are only reachable *through* an
  entry, killing the entry kills everything downstream.
- **Exits** — gated by the ss-rust PSK, which is simply omitted from guest
  profiles, so a guest has no exit outbound to select even if they edit the JSON.
  They now sit at tailnet addresses too, so the guest tailnet blackhole below
  denies them a second time, on a rule that was already there.
- **Everything that isn't the public internet** — an Xray routing rule blackholes
  guest flows to the tailnet, loopback and RFC1918. Enumerating what a guest may
  *not* touch is the losing side of the argument, so the rule denies every
  address that isn't the internet rather than the exit port range alone.

  **This only works because `routing.domainStrategy` is `IPIfNonMatch`.** These
  are IP rules, and under Xray's default `AsIs` an IP rule never matches a
  request whose destination is a *domain* — so a guest editing their profile to
  dial a hostname they control, with an A record pointing into the tailnet, fell
  through to `direct` and reached the mesh. `IPIfNonMatch` resolves after a
  non-matching round and matches again. An IP deny-list in front of a
  non-resolving strategy is decoration; if the strategy is ever changed back,
  these rules quietly stop meaning anything.

Delivery is owner-relayed: a bot can't cold-DM a handle, so on change the owner
gets one Telegram message grouping users under Admins / Guests, each URL a
tap-to-copy `<code>` block plus a `copy_text` inline-keyboard button.

## Metrics collect locally and ship over the tailnet

Collection is per node and shipping is central, which is the opposite way round
from the obvious design and the only one that survives the home uplink.

Each node runs a `vmagent` that scrapes only itself — node-exporter and the
kubelet on the node's own address, Cilium and Hubble beside them, and the
annotated pods scheduled there — then remote-writes to the single `vmsingle` on
the gateway. A central scraper reaching across to lady would turn every
residential-uplink blip into a hole in the graphs, because a missed scrape is
simply lost; a local scrape with a buffered remote-write replays the gap when
the link returns. The buffer is 512MB per agent, after which the oldest blocks
go rather than the node's disk filling.

The write leg rides the same tailnet path pod traffic already takes (see *The
two data planes*), so it inherits both the MTU accounting and the `pref-5209`
rule that keeps Cilium's identity marks out of tailscaled's bypass routing.

The store and Grafana's own state are both directories on the gateway, pinned
there rather than to the box holding the media: a dashboard on lady goes dark
exactly when the home internet does, which is when it is most wanted.

One caveat is worth knowing before reading a panel. node-exporter labels disk
throughput with the kernel device name — `sdb`, `sdc` — assigned by enumeration
order, so replugging the externals in a different order silently moves a series
onto a different disk. Where a panel can key on `mountpoint` via
`node_filesystem_*` it does, because `/mnt/kontent` is stable in a way `sdb` is
not. Throughput has no mountpoint to key on, so those panels stay device-labelled
and say so in the panel description.

## Media storage on lady

`/mnt/kontent` is one btrfs filesystem across lady's external drives, with
data and metadata in RAID1, so every block exists on two different disks.
Software sees one mount; adding a drive is `btrfs device add` followed by a
balance, and nothing that reads the library changes. RAID1 tolerates mismatched
sizes, and usable space is half the total unless one disk is larger than the
rest combined.

The pool is created and grown by hand. Those are one-off operations on a set of
disks, and a `mkfs` that runs on every provision is one enumeration change away
from formatting the library. A reprovisioned node needs nothing new: the pool
travels with the drives, and the seed's fstab entry mounts it by its filesystem
UUID, which every member shares.

Two CronJobs keep it honest. A monthly scrub reads every block and repairs any
copy that fails its checksum from the other. btrfs otherwise repairs only what
something happens to read, and a disk that dropped off the USB bus for a moment
comes back stale without saying so. A nightly read-only snapshot of
`/mnt/kontent/music` (a subvolume, so it can be snapshotted alone) covers
deletion, which a mirror copies instantly. The rest of the drive is replaceable
and is not snapshotted. Neither is a backup: both copies share a machine, a
power supply and a house.

Both jobs leave their result in node-exporter's textfile directory, because a
finished Job has no process left to scrape and its log is gone after three
runs. The Grafana "Storage" dashboard combines those with node-exporter's own
btrfs collector: how much data is redundant (which doubles as a balance's
progress bar), per-disk error counters, time since the last scrub and
snapshot, and a table of folders the last scrub could not repair. Those
folders have to be fetched again; a snapshot shares the damaged blocks and
cannot restore them.

## Break-glass SSH

Each box's only key is the ED25519 pair Pulumi generates for it, which lives in
stack state and is never exported. `adminSshKey` adds a human's key on top,
on the gateway and every edge.

It buys one thing, and it is worth being precise about which. Reading host
files, host networking and even `systemctl` are all reachable from a privileged
pod with `hostPID` and `nsenter` — SSH adds nothing there. The case it exists
for is **k3s failing to come up**: no API server, no kubectl, no privileged pod.
The mechanism for adding a key is the broken thing at that moment, which is why
the key is installed on every deploy rather than when it is wanted.

Four decisions hold it up:

**It arrives over SSH, not through `sshKeys` or `userData`.** Hetzner applies
both only at creation, so changing either forces a replacement — a new IP, a new
REALITY keypair, and every client profile rotating. `createAdminSshAccess` is a
`command.remote.Command` over the connection Pulumi already holds, the same
idiom as `createNetworkTuning`. Rotating the key is an ordinary deploy.

**It never touches the `authorized_keys` Pulumi authenticates with.** The key
goes in `/etc/ssh/admin_authorized_keys`, selected by an `sshd_config.d` drop-in
that lists root's own file first. A mistake in the shared file locks the deploy
out of the box it is deploying to, with no way back in. `sshd -t` runs before
anything is reloaded and the drop-in is removed if it rejects, so a bad config
fails the Pulumi resource rather than the daemon. `sshd -T` then asserts that the
daemon actually resolves the file: sshd takes the first `AuthorizedKeysFile` it
obtains, so a directive ahead of the include would leave a drop-in that reads as
installed and selects nothing.

**It is triggered by the server's id, not only by the key.** `dependsOn` orders
the command after the box; it does not re-run it when the box is replaced.
Triggered by the key alone the resource keeps its recorded success across a
rebuild, so the new box comes up with no admin key and the stack reports no
drift — nothing asks to be fixed. That is how the 26.04 rebuild produced a
gateway whose break-glass access had never been installed, and why
`createNetworkTuning` and `createAutomaticPatching` take the same trigger.

**Absent secret means no resource**, matching how `tailnet.authKey` gates the tailnet
relay. Removing the secret deletes the key from the boxes on the next deploy.

The reload is conditional on `ssh.service` being active: Ubuntu 24.04 activates
sshd from `ssh.socket`, where each connection is a fresh process that reads the
config anyway, and starting `ssh.service` there would fight the socket for `:22`.

## Pod network over the tailnet

The nodes reach each other only over the tailnet (lady is behind NAT with
nothing forwarded), so that is what pod traffic crosses. It crosses natively:
each node advertises its own podCIDR as a subnet route, the policy's
`autoApprovers` approve it for the cluster's tag, every node accepts the others',
and Cilium routes pods through the kernel to `tailscale0` with
`routingMode: native`. `createTailnetRoutes` keeps that asserted on every node.

It used to be VXLAN, and VXLAN halved throughput. The tun device takes TCP
segmentation offload but not tunnelled GSO, so encapsulated traffic reached
tailscaled one 1230-byte packet at a time, some fifty times the packet rate of
the same bytes as host TCP. tailscaled could not drain the queue, the tun
dropped about 17% of what was sent into it, and pod-to-pod TCP managed 29 MB/s
where host-to-host over the same tunnel does 103 MB/s. Every service behind the
ingress on the other node was capped by it.

Three details hold it together. `--snat-subnet-routes=false` keeps a pod's
own source address on arrival, which NetworkPolicy matches on. The pod MTU is
the tunnel's 1280, stated rather than detected. And `--accept-routes` is now on
for cluster nodes, which the VPS otherwise refuses (see Tailnet over the tunnel);
the approval scope is what makes that safe, since a route outside the pod
network or from another tag is never approved and so never accepted.

## Hardening notes

Live tradeoffs worth knowing, not necessarily bugs:

- **MPTCP is off on every node.** Go opens listeners as MPTCP by default, so
  every Go daemon on a node (the k3s API included, which is public) accepted it
  while nothing used it. CVE-2026-98432 made that remote root on unpatched
  kernels. `createNetworkHardening` (cloud boxes) and `mise-tasks/seed` (home
  nodes) carry the same sysctl file.

  There is no persistent nftables rule for that CVE's IP-options trigger. A
  boot-time unit ordered before `network-pre.target` with default dependencies
  forms a cycle with `cloud-init.service`, and systemd resolved it by leaving
  the gateway without a network. Anything loaded at boot on these nodes needs
  `DefaultDependencies=no`, as the stock `nftables.service` has.

- **Ubuntu's AppArmor stacking restriction is off on nodes that run
  containers.** On 26.04's 7.0.0-42 kernel it labels container processes
  `cri-containerd.apparmor.d//&unconfined`, which containerd's profile does not
  accept as a signal peer, so containers cannot signal their own processes and
  postgres never finishes starting. `kernel.apparmor_restrict_unprivileged_unconfined = 0`
  restores the plain label at the cost of that restriction, until a k3s release
  carries containerd/containerd#14487.

- **The primary's default SNI is one of our own names, and only one that
  survives category filters.** REALITY has a single `dest` fallback, and every
  non-proxy TCP/443 connection (every real public visitor to the site) is
  forwarded there, so `dest` must stay the local Traefik or public access
  breaks. That makes our own names the only SNIs `dest` can answer
  consistently: with `koan.rocks` the ClientHello names a domain whose A record
  is this box, and a prober who connects with that SNI gets Traefik's real
  Let's Encrypt certificate for it and the real kōan site. SNI, IP and
  certificate all agree. A borrowed name cannot do that here: a probe with
  `www.microsoft.com` gets Traefik's default certificate, and a passive observer
  sees a Microsoft ClientHello aimed at a Hetzner address that has never been
  Microsoft. Both are now checked for routinely. The GFW replays and probes
  suspected proxy servers ([GFW Report, IMC 2020](https://gfw.report/publications/imc20/en/)),
  nDPI flags an SNI that does not belong to the destination address
  ([ntop](https://www.ntop.org/when-snis-cannot-be-trusted/)), and the leaked
  Geedge tooling sells that class of check to several states
  ([GFW Report](https://gfw.report/blog/geedge_and_mesa_leak/en/)).

  Own names were avoided before for a reason that still holds, and it decides
  *which* own name. Content-filtering middleboxes choose what to TLS-intercept
  from the SNI's reputation category; FortiGuard rates `blit.cc` "Other Adult
  Materials", so any FortiGate running adult filtering (pubs, trains, schools,
  hotels) forges a certificate for it and every REALITY handshake dies with
  `x509: certificate signed by unknown authority`. `blit.cc` is therefore never
  a server name. `koan.rocks` is a separate domain with an ordinary product site
  behind it, which is what a classifier rates on. If it is mis-rated anyway, its
  leaves fail on that network and the client moves to Hysteria2 or to kratt's
  name, with the gateway's borrowed ones left to pick by hand. The cost of the
  own name is that these leaves are tied to our domain: blocking `koan.rocks`
  (or this address) blocks them, while the borrowed names die only with the
  address. kratt does the same with `queensheadstratford.london`, which redirects
  to a pub's page and shares no domain with the gateway: its `dest` is the
  Traefik on its own loopback, so the two entries have no name, certificate or
  address in common to block. (Edges front no site, so their `dest` *is* the external site they mimic and none of this applies. The
  only threat none of this beats is allowlist-style censorship.)
- **One identity isn't enough, so `serverNames` is a list.** The ways a decoy
  dies don't overlap: a category filter forges whatever it rates as adult, while
  a national firewall blocks the biggest names outright. The server accepts
  every name on the list — keys, shortIds and `dest` are shared — and the client
  carries one outbound per name. The first name is the default: before the first
  probe completes the urltest uses its first member, and afterwards it moves only
  when another beats the current one by more than the tolerance, which REALITY
  leaves on one address rarely do.

  `autoNames` decides which of them the urltests try. `all`, the default, lets the
  client settle on an identity the local network tolerates without anyone
  touching a setting. The gateway and kratt set `first`, which keeps the
  automatic choice to each one's own name on each port and leaves the borrowed
  names in the picker. Trying them all sends four large companies' names to one
  hosting address every probe interval from every client, and a name that does
  not belong to its address is what scans and consistency checks look for; Xray
  itself warns against Apple and Microsoft names. For **guests**, who are
  reality-only, a network that forges `koan.rocks` leaves kratt's own name,
  in another domain and category, as the unattended fallback.

  The borrowed names are the ones China does not block: `www.microsoft.com`,
  `www.apple.com`, `www.bing.com`, `www.baidu.com`. `www.google.co.uk` and
  `vk.com` were on the list and are not any more: both are blocked in China by
  SNI, so each urltest round sent this address a ClientHello for a name the
  firewall resets on sight: a leaf that cannot work there and stands out. In a
  British pub Microsoft and Apple are as untouchable as Google was. Two costs
  remain where they are tried. Each name is another probe every urltest
  interval, on top of one per hy2 port, so the list should stay short. And a
  name whose real service lives in one country (`www.baidu.com`) is a *stronger*
  anomaly than a global one when pointed at a hosting address elsewhere; it earns
  its place by surviving category filters, not by being convincing to a firewall
  that checks.
- **Trust anchors are pinned wherever we control the client.** A public CA
  bundle trusts a hundred-odd organisations and everything they cross-sign, and
  the clients here (unbound, rustls, sing-box) do not consult the CRLSet or
  OneCRL lists browsers use to block a compromised intermediate. Eight
  eMudhra intermediates, cross-signed by a Sectigo root, shipped with private
  keys recoverable from their public certificates; any client trusting that
  root accepted certificates anyone could forge. So:
  - **REALITY** authenticates the server by the x25519 key in the profile; no
    CA is involved.
  - **hy2** pins the server's self-signed certificate in the profile
    (`tls.certificate`) rather than skipping verification. Salamander hides the
    handshake from observers, but every admin holds the obfs password, so
    without the pin any one of them could sit in the middle and collect the
    others' hy2 passwords. Gateway and edge certs are both minted by Pulumi.
  - **unbound** trusts only SSL.com's roots for its DoT upstream
    (`packages/vpn/src/unbound-roots.pem`, used by both the pod and the
    SSH-installed unit), and **auth** only Sectigo's USERTrust and Public Server
    Authentication roots, which GitHub chains to (`apps/auth/roots.pem`,
    compiled into the binary). Each holds the issuing CA's current roots in both
    key types, so a reissue or a dropped cross-sign within that CA is survived.
    AAA Certificate Services, the root that cross-signed the eMudhra
    intermediates, is in neither. A change of CA is not survived and fails
    closed: DNS upstream errors (serve-expired carries the cache for a day) or
    GitHub logins fail. The fix is replacing the file.
  - **Still on public PKI:** profile downloads (the device's trust store),
    tailscaled's control plane, and the vendor installers the edges `curl`.
- **SSH (22) is open to the world.** Key-only ED25519, so it is authenticated,
  but reachable. Tailnet-gating it would shrink the attack surface and adds
  lockout risk on a box whose whole job is being reachable — and the tailnet is
  a pod on that cluster, so gating it would remove exactly the access needed
  when the cluster is the thing that broke. Left open by choice.
- **The NetworkPolicies are enforced now, and the first thing they caught was
  ours.** The old home cluster ran flannel, a pure overlay with **no policy
  engine at all**: a NetworkPolicy was accepted by the API server, stored,
  listed by `kubectl get netpol` — and implemented by nothing. Every policy in
  this repo was decorative, proved empirically when a pod reached an address a
  policy plainly denied.

  k3s here runs `--flannel-backend=none --disable-network-policy` with Cilium as
  the CNI, so they mean something. The immediate consequence was a real outage:
  Hydra's migration Job could not reach Postgres, because Postgres admits
  `app=mcp-gateway` and `app=mcp-gateway-hydra` and a Job's pod carries nothing
  but `job-name` and `controller-uid`. A denial drops rather than refuses, so it
  presented as a dial timeout to a Service with healthy endpoints — the
  hardest-to-read symptom of the lot.

  Worth internalising: policies written under a non-enforcing CNI have never
  been tested, so switching CNI is not a hardening step but a behavioural
  change. Anything that talks to anything should be assumed broken until shown
  otherwise.

- **What runs as root is what cannot avoid it.** A container that binds a
  privileged port on the host network (xray on :443, unbound on :53, samba on
  :445) has to be uid 0 unless its binary carries the capability itself:
  Kubernetes puts an added capability in the effective set only for root, and
  a `hostNetwork` pod cannot lower `net.ipv4.ip_unprivileged_port_start`
  because that is the host's own namespace. The same goes for what manages the host itself (the btrfs
  maintenance, the tailnet-rule and tailnet-routes DaemonSets, the two chown
  init containers). Everything else runs as a fixed non-root uid with
  `runAsNonRoot`, so an image that switched back to root fails to start instead
  of running as root. A workload that owns data on a host directory gets a uid
  of its own (Grafana 472, VictoriaMetrics 8428) rather than `nobody`, which
  the public web servers share, so an escape from one of those does not land
  as the owner of the data. The static servers built by `createService` also
  have no egress at all, DNS included: they answer requests and start none.

- **Hysteria carries its capability on the binary.** `apps/hysteria` is
  upstream's image with `cap_net_bind_service=+ep` set on the binary, so it
  runs as uid 65534 and still binds :443. Exec refuses a binary whose file
  capability has the effective bit unless that capability is in the bounding
  set, so every hysteria container adds `NET_BIND_SERVICE` there, the
  alternates included. containerd keeps the capability under no_new_privs
  (checked with a test pod: `CapEff` 0x400, `NoNewPrivs` 1), so privilege
  escalation stays off. Redirecting 443 to a high port with nftables was the
  alternative and was rejected: UDP GRO looks up the socket by the pre-NAT
  port, so the daily-driver port would lose it.

- **Cilium's packet marks collide with tailscaled's routing rules, and the
  collision selects victims by identity arithmetic.** Cilium stamps the
  sender's security identity into skb mark bits 16–31 on cross-node traffic;
  Tailscale claims mark `0x80000/0xff0000` as "bypass table 52" and routes
  matches via the main table — out the public interface. So a pod whose
  identity is ≡ 8 (mod 256) had its cross-node packets silently exit
  eth0 toward CGNAT space: one pod unreachable between nodes while its
  neighbours answer, appearing and disappearing as identity allocation
  happens to land on a colliding value. CoreDNS drew identity 21000 (0x5208)
  and cluster DNS died for every pod on the agent node. Neither side has a
  knob, so `createTailnetRule` (a DaemonSet) holds `ip rule`s ahead of the
  bypass rules — pref 5209 for 100.64.0.0/10, 5208 for the pod network —
  sending both to the tailnet table regardless of mark. If cross-node traffic to *one specific pod* ever
  blackholes again, check that rule is present before anything else.

- **hy2 uses adaptive congestion control (BBR) everywhere; Brutal is not
  offered.** Setting bandwidth hints switches Hysteria2 to Brutal, which paces
  to a fixed rate and ignores loss — it stomps through lossy censored *fat*
  links, and on a slow or metered one it blasts loss into a small pipe and feels
  worse. A `hy2b-*` variant carrying 1G/1G hints used to sit in the selector for
  manual use, and was dropped: the rate was a guess rather than a measured line,
  which is the case where Brutal hurts, and being manual-pick-only it never
  entered the urltest that does the actual work. Re-add it tuned to a real
  measurement if a fat hostile link ever justifies it. Reality has no such knob —
  its speed is all MTU.
- **The tun stack is `mixed` (kernel TCP + gVisor UDP), and that's load-bearing
  for nesting another VPN inside this one.** A common use is nesting a UDP-based
  corporate VPN (e.g. AWS Client VPN, OpenVPN/UDP) inside the tunnel to shield
  its first hop from local DPI: the nested VPN's *endpoint* has no specific route
  so it falls to sing-box's default and egresses at the gateway (DPI sees only
  hy2/reality), while the routes the nested VPN pushes (its VPC CIDR) are more
  specific and send that traffic down its own tun. The catch: the kernel
  `system` stack silently drops the *nested UDP* even when routing is provably
  correct — only gVisor's UDP stack reassembles it and does endpoint-independent
  NAT. So `mixed`/`gvisor`, never `system`, if nesting is in play. Operational
  gotcha: reconnecting/updating sing-box tears down anything nested on top of it,
  so the order is always **sing-box first, then (re)dial the inner VPN**.
