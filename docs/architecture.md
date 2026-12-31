# Architecture

jaritanet is a personal Kubernetes cluster and a censorship-resistant VPN in one
Pulumi program. This page says how the parts fit together and why, where the code
does not. How to operate it is in the [README](../README.md), the mesh is in
[netbird.md](netbird.md), and putting things back is in [recovery.md](recovery.md).

## The whole system

Three machines form one k3s cluster. sympathy, a Hetzner VPS, is the control plane,
the ingress and the first VPN entry. kratt, a VPS at another provider, is a second
entry and runs nothing else. lady, at home behind NAT, holds the disks and the
workloads that need them.

A VPN client chooses how it enters (`entry-select`) and where its traffic leaves
(`exit-select`). Everything passes through an entry; an exit is a second hop
beyond it, over NetBird.

```mermaid
flowchart TD
  CLIENT["VPN client"]
  VISITOR["public visitor or probe"]

  subgraph vps["sympathy"]
    subgraph entry["transports: DaemonSets on the host network"]
      XR["Xray VLESS-REALITY<br/>tcp :443"]
      HY["Hysteria2<br/>udp :443, :3478, :4500"]
      UB["unbound<br/>127.0.0.1:53"]
    end
    TR["Traefik<br/>hostPort 8443"]
    APPS["services"]
  end

  EXIT["exit on lady, kratt or sympathy"]
  INET(("internet"))

  CLIENT -->|reality| XR
  CLIENT -->|hy2| HY
  CLIENT -.->|"DNS through the tunnel"| UB
  VISITOR -->|HTTPS| XR
  XR -->|"not a client: 127.0.0.1:8443"| TR --> APPS
  XR --> INET
  HY --> INET
  XR -->|NetBird| EXIT
  HY -->|NetBird| EXIT
  EXIT --> INET
```

Xray owns TCP `:443` on sympathy. REALITY proxies a connection that carries a
valid client's credentials and relays any other to `dest`, which is Traefik on the
host's loopback. A visitor and a censor's probe therefore both get the real website
with its real certificate, and the traffic that hides the proxy is genuine. UDP
`:443` is separate and belongs to Hysteria2. `dest` has to stay the local Traefik,
because every public visitor arrives through it. The firewall does not open 8443, so
HTTPS reaches Traefik only through Xray.

Xray sends Traefik the client's address in a PROXY header. Traefik trusts that
header from the pod range, because the relay arrives from an address there that
Cilium picks at random, and a CiliumNetworkPolicy denies pods the port, so that no
pod can claim another's address (`packages/ingress/src/ingress.ts`).

## The cluster

One `pulumi up` creates the VPS, installs k3s on it over SSH, reads the kubeconfig
back and deploys into the cluster it made. Cilium is the CNI and replaces
kube-proxy, so NetworkPolicies are enforced and Traefik's hostPort works.

### Starting without the mesh

The gateway has to start alone, because the server the mesh depends on is a pod in
its own cluster. Its Kubernetes address, `10.99.0.1`, is on `jnet0`, a local
interface that does not need NetBird, and k3s, Cilium, Traefik, Xray and NetBird's
server start with the public API address and the host's DNS.
`mise run netbird:check-bootstrap` checks this. Its `--isolated` option is for a
planned drill with NetBird's client stopped.

The client is a systemd unit on every node rather than a pod, since an agent takes
its NetBird address as `node-ip` and so needs it before k3s starts.

### The kubeconfig

Pulumi replaces a Kubernetes provider when it takes a change in its configuration
for another cluster, and every resource made through it goes too: Cilium, the
Services, the volumes. The provider's `clusterIdentifier` is the server's id, so only
a new server replaces it. New certificate authorities or a new `apiHost` update it in
place. The kubeconfig is read by a command of its own, triggered by the server and
not by the installer, so editing the install command does not touch the provider.

A new cluster on the same server, such as after an uninstall of k3s, therefore looks
unchanged to Pulumi. Bump the kubeconfig command's tag and deploy with
[`deleteUnreachable`](../README.md#deploying): with the tag alone the deploy fails, or
without `--refresh` succeeds and leaves the cluster empty. A rebuild from Hetzner's
console keeps the server's id too, and then none of the commands that set the box up
run again.

### Upgrades

Pulumi has no connection to lady, so k3s is upgraded from inside the cluster.
Rancher's system-upgrade-controller runs a server Plan and then an agent Plan,
both reading `k3s.version`. The server Plan cordons and does not drain, because
there is no other server to drain to.

Cilium's version travels separately, as a Helm release, and a mismatch with
Kubernetes gives a cluster that reports healthy and moves no packets.
`CILIUM_K8S_SUPPORT` holds the pairs Cilium tests and `K3sConfSchema` refuses any
other. The version updater follows patches of both. A minor moves by hand, in
`packages/infra/src/versions.ts` and the entry's `tagPrefix` in
`.github/tracked-versions.yml` together.

### Running a build of main

An app normally runs its latest release. On its main track it runs the newest build
of its `main` whose checks passed, so a change can be used without a release.

The app's repository tags that image `main` and labels it with its commit. The
version updater reads the label and pins the commit's full SHA, never `main`: the
pod's image then changes with each build, so the node pulls it. The app's Pulumi
package goes on following releases, and deploys the pinned build.

To put an app on it, taking kōan's as the example:

1. The package has to accept an image: kōan's takes `image.tag`. One that does not,
   as dïther's does not, needs that option added in its own repository
   and released first, for every workload that runs the image.
2. Add the commit under the app's name in `packages/infra/src/versions.ts`. The
   revision label of its `main` image says which:
   `docker buildx imagetools inspect ghcr.io/radiosilence/koan:main --format '{{json .Image}}'`.
3. Pass it to the app in `packages/infra/src/services.ts`.
4. Add an entry with `imageTag: main`, and the `image` it is a tag of, to
   `.github/tracked-versions.yml`, beside the one for the package.

To stay on one build, or go back to an earlier one, set the pin by hand and give the
entry a `hold` with the reason. Without it the next run of the updater moves the pin
to the newest build again. Any entry can be held.

To go back to releases, remove what steps 2 to 4 added. A build of main may have
migrated the app's database past what the last release can open, which holds for an
earlier build too. Wait for a release that contains the build that was running, or
restore a backup from before it. In that case stop the app, put the files back, and
deploy the older version with the app still stopped: the build that was running would
migrate the restored database again. For kōan, follow
[recovery](recovery.md#koan) with the deploy in place of scaling back to 1.

A main build may need a setting that the released package does not have yet. That
setting waits for the release.

### The mesh

Cilium routes pods natively: a pod's packet crosses the mesh with its own source
address, which is what the policies match on. NetBird carries it by one Network
Route per node, for that node's pod range, and one for `10.99.0.1`. These go to
the servers only and are never masqueraded.

A few details on each host hold this together
(`packages/hetzner/scripts/netbird-routing.sh`, `install-routing.sh`):

- NetBird keeps its routes in table 7120. A rule at priority 104 sends cluster
  destinations there, because Cilium's packet marks can equal the one NetBird uses
  to bypass its own rule.
- systemd-networkd removes rules it did not make each time it starts, which an
  update of libc causes. NetBird's drop-in tells it not to, so networkd's own user
  has to be able to read that file. A timer sees to both.
- An nftables table, `jaritanet_mesh`, limits what a peer may forward through a
  node to the cluster's own addresses.
- NetBird drops what arrives from a source its policies do not name, and neither
  pods nor `10.99.0.1` are peers. The Kubernetes ports are opened for them in
  NetBird's own chain, and a timer puts the rules back, since the client rebuilds
  that chain. `NB_SKIP_NFTABLES_CHECK` pins the client to iptables. Without it a
  reboot could move the chain and leave the kubelet unreachable.
- The client listens on 41820, because the VPN's port-hopping range covers
  WireGuard's usual port. The server's STUN is on 3479, because Hysteria2 has 3478.
- `wt0` has an MTU of 1280, and so do the pods. A larger pod MTU loses full-size
  packets silently.

The server keeps its state in `/var/lib/jaritanet/netbird`, as uid 8081. The
gRPC streams have an Ingress of their own without Traefik's read timeout, which
would cut them every minute. Traefik does not route `/api/setup` to the server. The
owner's password is set from the hash in 1Password at each start, so one set in the
dashboard lasts until the server restarts. After
`mise run netbird:credentials rotate-owner`, deploy before running it again.

Geolocation updates are off, because with them on the server does not start when
NetBird's download host is unreachable. To refresh the databases, delete
`GeoLite2-City_*.mmdb` and `geonames_*.db` from the state directory and restart
the server while that host answers.

The updater follows the server's patches seven days after release and moves the
client in `install-netbird.sh` in the same commit. The deploy installs that client
on the public hosts, where it runs from its next restart; lady's is installed by
hand. A minor moves by hand, with the pin, the script and `tagPrefix` together.

### Two resolvers

unbound answers VPN clients, who dial `127.0.0.1:53` through the tunnel and so
reach the entry's own loopback. It forwards to Cloudflare over TLS, so no lookup is
in the clear at either end. coredns answers pods and forwards to 1.1.1.1. Pointing
clients at coredns would send their lookups out in plaintext and could answer them
with Services inside the cluster.

k3s is given `--resolv-conf`, because Ubuntu's own file names a stub at
`127.0.0.53`, which inside coredns's pod is the pod itself. Without the flag no pod
can resolve an external name, while the VPN keeps working.

## The transports

Neither transport is WireGuard or OpenVPN, whose signatures are fixed and easily
classified.

| Transport | Wire | Role |
| --- | --- | --- |
| Hysteria2 | QUIC with Salamander obfuscation on UDP 443, 3478 and 4500, and hopping across 50000–59999 | Daily use: fast, and tolerant of loss |
| VLESS-Vision-REALITY | TCP 443, 2083 and 2096, looking like TLS 1.3 to a real site | Networks that block or throttle UDP |
| VLESS-XHTTP-REALITY | TCP 2053, multiplexed HTTP/2 with the same REALITY identity | sbr only: networks that count parallel handshakes or classify TLS in TLS |
| VLESS-XHTTP by CDN | Cloudflare's addresses | sbr only: when the gateway's address is blocked |

REALITY carries TCP inside TCP, so it slows sharply on a lossy link. That is a
property of the transport and not a fault in the configuration.

No single UDP port survives everywhere. Middleboxes that inspect TLS block QUIC on
443, and countries that block VoIP block 3478, so the server listens on ports a
restrictive network has to allow on purpose and the client finds one that works.
Each fixed port is its own process, so each fails alone. Port hopping redirects a
range to the 443 process and moves the client's one connection between ports, so a
block on a single port does not end it. Keep the lists short, because every port
and every server name is another probe for each client. The reasoning per option is
in `packages/vpn/src/hysteria.schemas.ts` and `xray.schemas.ts`.

Hysteria2 uses BBR. Bandwidth hints would switch it to Brutal, which sends at a
fixed rate whatever is lost and floods a slow link.

### How the daemons run

Xray, Hysteria2 and unbound are DaemonSets on the host network. They have to own
the host's ports, see clients' real addresses, and share the host's loopback, which
is how Xray reaches Traefik and clients reach unbound. Since two copies cannot
share a node, each updates by deleting the old pod first (`maxSurge: 0`). An update
that starts the new pod first would wait forever for a port still in use, and the
same holds for Traefik.

They run on nodes labelled `jaritanet.radiosilence.dev/vpn-entry`. The key is one
binding, `VPN_ENTRY_LABEL`, because a selector that matches nothing schedules
nothing while the cluster reports itself healthy. Each is one DaemonSet per entry,
pinned by node name. Xray and Hysteria2 have a Secret per entry too, so no entry can
read another's credentials. A deploy finishes the gateway's before it starts the
others.

If a transport looks healthy and behaves wrongly, check which process owns the
port: a pod that lost the race for it can still report `Running`.

Two settings belong to the node. `createNetworkTuning` sets BBR with `fq`, and UDP
buffers of 16 MB, without which QUIC drops datagrams under load.

### Which name REALITY shows

A REALITY client claims a server name, and an observer can compare that name with
the address and the certificate behind it. The first name on each entry is
therefore one it serves itself: `koan.rocks` on sympathy and
`queensheadstratford.london` on kratt. The two entries share no name, certificate
or address that could be blocked together.

Not every name of ours will do. Content filters choose what to intercept by a
name's reputation, and `blit.cc` is rated as adult, so a filtered network forges
its certificate and every handshake fails. Never use it as a server name, nor as
the host the profiles are fetched from.

The names after the first are borrowed: large sites that China does not block.
They are for picking by hand, on a network that forges the first. On a hosting
address a borrowed name is what a scan looks for, so `autoNames: "first"` keeps the
automatic choice to the entry's own.

### CDN-fronted XHTTP

`gateway.xray.xhttp` adds an entry behind Cloudflare, at `upload.dither.win`, for
when the gateway's own address is blocked:

```
client -> Cloudflare (TLS, Cloudflare's certificate)
       -> origin :443 -> Xray REALITY (name not accepted, falls back)
       -> Traefik (Let's Encrypt certificate for the name)
       -> secret path -> Xray VLESS + XHTTP inbound on :10443
```

Cloudflare terminates the TLS and VLESS adds no encryption, so Cloudflare can see
each client's address and anything in the tunnel that is not itself encrypted. It
is the slowest path and the last the client tries.

To move it to another name:

1. Choose a hostname in a configured zone that no service uses, and not under
   `blit.cc`. The deploy refuses one that is in use, and makes its record proxied.
2. Have the zone, or that name, use the SSL mode Full (strict), so that Cloudflare
   verifies the origin's certificate. `createCdnCache` already does this for
   dither.win.
3. Leave REALITY's `limitFallbackUpload` and `limitFallbackDownload` unset. All of
   this entry's traffic arrives through REALITY's fallback.

`xhttp` is an extension of sbr, and a sing-box core refuses a profile that contains
it. Each user therefore has two profiles: a plain one, still served for existing
sing-box subscriptions, and `<name>.sbr`, the one Telegram announces.

### dïther behind Cloudflare's cache

dither.win is proxied by Cloudflare so that a burst on one shared link is answered
from its cache. dïther decides what is cached through `Cache-Control`, and video
always comes from the origin, since Cloudflare's terms reserve caching it for paid
products.

Traefik does not trust `X-Forwarded-For` from Cloudflare's ranges, because any
Cloudflare customer's Worker connects from them. Rate limits on dither.win count by
the edge's address, and dïther itself reads `CF-Connecting-IP` only on connections
from those ranges.

### Cameras that upload to dïther

A camera with Frame.io Camera to Cloud can be brought to dither.win instead
([dïther's README](https://github.com/radiosilence/dither#cameras-that-upload-by-themselves)).
It is told to use sympathy's public address as its DNS server, where dïther answers
for `api.frame.io` with the same address and refuses every other name. The camera's
connection then passes Xray, as any visitor's does, and Traefik hands it to dïther by
its server name with TLS unopened.

dïther's port 53 is published on the public address alone. Cilium answers a `hostPort`
without a `hostIP` on the node's loopback too, which is how Xray reaches Traefik, and
on 53 that would take `127.0.0.1` from unbound and `127.0.0.53` from the host's own
resolver.

## The client profile

`buildProfile` in `packages/vpn/src/singbox.ts` writes each user's profile with both
selectors. Any entry in the cluster composes with any exit. With several entries,
`entry-select` offers `auto-all` or a group per host, and a leaf is named for what a
network blocks: a port for Hysteria2, a name for REALITY.

Four parts of it break clients quietly if changed:

- `hijack-dns`, after `sniff`. Without it DNS leaves as raw packets to a resolver
  that does not exist, and nothing resolves.
- DNS is pinned to `entry-select`, so it never takes the exit hop. The first
  resolver is the entry's unbound. sing-box does not fail over between resolvers, so
  if that cache is down, set `final` to `cf-doh` by hand.
- The tun stack is `mixed`. The `system` stack drops the UDP of another VPN nested
  inside this one. Reconnecting this VPN ends a nested one, so connect this first.
- Every client has to run at least the core that `singbox.core.test.ts` pins, since
  one unknown field stops a profile from loading on every device at once. That test
  runs the real core in CI. It does not cover the sbr profile.

Xray blocks private destinations by default. `FREEDOM_FINAL_RULES` lets
administrators reach the entry's unbound and the mesh; without it DNS fails over
REALITY and works over Hysteria2.

The client measures each path by fetching a file larger than 64 KiB, because some
censors let a handshake through and freeze what follows. The file is hosted on none
of our entries: one entry going down would otherwise fail every probe.

### Users

`secrets.vpnUsers` lists the users, a trailing `+` marking an administrator. Each
has their own credentials per entry and their own profile at an unguessable path.
Removing a user removes both at the next deploy.

| | Administrator | Guest |
| --- | --- | --- |
| REALITY | yes | yes |
| Hysteria2 | yes | no |
| Exits | all | none |
| Mesh `10.91.x.x` | yes | no |

The limits are enforced on the server, so editing a profile gains nothing. Guests
have REALITY only because Xray can apply rules by user and Hysteria2's ACL cannot.
They leave through an outbound that blocks every private range and the entries' own
addresses except their websites (`packages/vpn/src/destinations.ts`). Hysteria2 and
the exits refuse private ranges from the same list; Hysteria2 excepts DNS and the
mesh.

## Entry nodes

An entry node is a VPN entry on another provider's box that joins the cluster as an
agent, so that a block on Hetzner's ranges does not take every entry. `entryNodes`
in `packages/infra/src/stack.ts` declares them and `entry-node.ts` sets them up.

1. Put the gateway's public key (`gateway-ssh-key` in Pulumi state) in root's
   `authorized_keys`, usually through the provider's order form. The box runs
   Ubuntu or Debian.
2. Read its [host key](recovery.md#host-keys) into `packages/infra/known_hosts`.
3. Add it to `entryNodes`, and follow
   [adding a server](netbird.md#adding-or-replacing-a-server). The agent joins only
   once the box is enrolled in NetBird, so enrol it when the client is installed,
   and deploy again if the join timed out.

The box gets the gateway's tuning, patching and hardening, but keeps its own kernel
and has a ufw firewall in place of Hetzner's. ufw refuses forwarding from the public
interface only, because Cilium sends pod packets through the kernel's forward path.
The taint `jaritanet.radiosilence.dev/vpn-only` keeps other workloads off it.

`site` gives the node a website of its own for REALITY to show, with its own
certificate by HTTP-01, so that no Cloudflare token is on the box and serving it
does not depend on the gateway. Without one, `dest` is an external site.

To rebuild it, reinstall the box, put the key back, replace its
[host key](recovery.md#host-keys) and change `installed`: the
deploy cannot otherwise tell that the machine is new. A Debian release upgrade is
done the same way. Pulumi holds the node's password, without which k3s would refuse
the rebuilt box its old name. Its NetBird address changes, so follow the steps for
replacing a server.

While the gateway is down, the pods on an entry node keep serving and nothing new
can be scheduled there.

### Core and satellite nodes

A node is core unless its entry in `entryNodes` says `satellite: true`, as kratt's
does. A deploy stops in its preview, naming the node, when a core node is not Ready
(`packages/infra/src/core-nodes.ts`). It asks again for a minute or two first, in
case the node is restarting. For a satellite it only warns.

Kubernetes wants no pod of a DaemonSet on a node that is down, provided the pods do
not tolerate the taints it then carries, so a deploy does not wait for one. Give a
DaemonSet the taints it needs by name, since `operator: Exists` without a key covers
those too. The pod on the dead node stays bound to it, and carries on when the node
returns. A pod that fails on a Ready node still fails the deploy, on a satellite too.

A changed template deletes the pod on the dead node, but it stays Terminating until
the node returns, and it is replaced then. Until then it uses up one of the
DaemonSet's `maxUnavailable`, and with none left no other node is updated either. So
the metrics DaemonSets, which run on every node, allow one more than there are
satellites, and with every node up they update that many at once. The transports
have a DaemonSet per entry instead, so that two entries never restart together.

Two changes still fail while a satellite is down:

- One to its host, such as a script that every node gets or a new
  [host key](recovery.md#host-keys), because the deploy makes it over SSH. Skipping
  it would also skip the steps that bring a reinstalled box back.
- One to Cilium, a patch from the updater included. Its agents have to tolerate a
  node that is not Ready, since they make it Ready, and Helm waits for all of them.

Return the node and run the deploy again. If it is gone for good, remove it from the
cluster and from `stack.ts`. The k3s upgrade Plan takes one agent at a time, so an
agent that is down can also hold up the others' upgrades, without failing a deploy.

### Edges

`edges` adds standalone entries outside the cluster, with the transports as systemd
units: a Hetzner server made by the deploy, or an existing box given by `host`.
There are none at present. An edge is not on NetBird, so it reaches neither the mesh
nor an exit, and it sends no metrics. Prefer an entry node.

## Exits

An exit is an ss-rust server on the host network of the machine whose address the
traffic should leave from. Every node is one, listed in `exits` in `stack.ts`. The
entry dials it at its NetBird address, so it works behind NAT with nothing
forwarded.

`server` is pinned and does not follow a new enrolment. When it is stale the pod and
the profile both look healthy and the entry dials an address nobody answers on, so
compare it with `netbird status` on the host. Traffic does not fail over between
exits, because a different exit is a different public address.

lady's connection has no IPv6. If something works by direct egress and fails only
through that exit, suspect a hardcoded IPv6 address first.

The alternatives do not fit. A NetBird exit node replaces the whole machine's
default route and cannot be chosen per connection. Cilium's egress gateway accepts
connections and drops their traffic when its node is down, where a dial to an
offline exit simply fails.

An exit blocks every private range, so leaving through lady does not lead to the
home LAN.

mariastew's BitTorrent traffic uses no exit. It leaves lady directly, as ordinary
home traffic, because trackers often refuse datacentre addresses.
`mariastew-portmap` asks the router for its port over UPnP, and is a separate pod
because discovery needs the host network, which the pod that can write to the media
library should not have.

## Metrics

Each node runs a vmagent that scrapes only itself and sends to VictoriaMetrics on
sympathy, buffering on disk while the link is down. A central scraper would lose
every sample taken while the home uplink is out. The store and Grafana are on
sympathy, because a dashboard on lady would go dark when it is most wanted.

Disk throughput is labelled by device name, which changes when the drives are
plugged in differently. Panels use the mount point where one exists. Anything
summed per pod has to exclude `container=""`, which reports the same usage again.

The *Disk IO by app* dashboard says which app is making a disk busy, and opens on
lady's two hard drives. Compare an app with its disk in bytes and never in
operations: the kernel counts an app's before it merges adjacent requests and the
disk's after, and the monthly scrub differs by about ten times. Written bytes are
counted on both RAID1 drives, but the second copy is not always charged to the app
that wrote it. What is not appears under *Throughput no app accounts for*.

### Alerts

Grafana sends a Telegram message when a pod uses far more memory than it usually
does, a node is not Ready, stops sending metrics or is short of memory, or containers
keep failing. The
rules and their thresholds are in `packages/metrics/src/alerts.ts`. Grafana is
already running beside the store and can send to Telegram itself, where vmalert would
need an Alertmanager as well. Rules provisioned from a file cannot be edited in
Grafana, but can be silenced there.

A rule also reports when its metric is gone from every node, since Kubernetes may
rename several of them in a minor release.

Grafana resolves names through sympathy's own resolver and not CoreDNS, which may be
on the node that failed. Everything else it needs is on sympathy, so it cannot report
that sympathy is down. The `gateway-check` workflow does that from GitHub, by asking
Grafana whether it is up. It is late by however long GitHub delays its schedule.

To check that messages arrive, run `gateway-check` by hand with `test` set, and use
*Test* on the `telegram` contact point in Grafana.

## Media storage

`/mnt/kontent` on lady is one btrfs filesystem in RAID1 across its external drives.
It is created and grown by hand, and must stay so: a provisioning step that runs
`mkfs` is one renumbered disk away from formatting the library. The seed mounts it by
UUID, so a rebuilt node finds it. To add a drive, use `btrfs device add` and then a
balance.

The volumes that serve the libraries do not create a missing path, so with the
drives absent their pods stay Pending and no application mistakes an empty directory
for an empty library.

A monthly scrub repairs bad copies and reports by Telegram, and a nightly snapshot
of `music` covers deletion. Neither is a backup, since every copy is in one house.
[Backups](recovery.md#backups) lists what is copied elsewhere.
The Storage dashboard lists folders the scrub could not repair. Those have to be
fetched again, because a snapshot shares the damaged blocks.

## Hardening notes

This repository's pods that hold a secret or state are pinned by node name, with
`nodeByName` in `packages/k8s/src/placement.ts`. An agent can change its own node's
labels but not its name, so a label would let one node attract another's pods.

NetworkPolicies are enforced, and a wrong one drops packets, so it looks like a
timeout to a healthy Service. `hubble_drop_total{reason="POLICY_DENIED"}` shows it.
A Job's pod carries only `job-name` and `controller-uid` unless given labels, which
is easy to miss when a policy admits by `app`.

A container is root only if it has to be: to bind a privileged port on the host
network without a file capability, to manage the host, or to hand a directory to its
owner. Everything else sets `runAsNonRoot`, and a workload that owns data has a uid
of its own, so that an escape from a public web server does not land as the owner.
`apps/hysteria` puts the capability on its binary, and each of its containers has to
keep `NET_BIND_SERVICE` in the bounding set or the binary will not start. Do not
redirect 443 to a high port to avoid this: the kernel's UDP offload looks up the
socket by the port before the redirect.

Trust is pinned where we control the client. REALITY uses the key in the profile,
Hysteria2's certificate is pinned in the profile, and unbound and `apps/auth` trust
only [the roots their upstream uses](recovery.md#upstream-certificate-authorities).
A deploy connects only to a server that proves its
[pinned host key](recovery.md#host-keys), since it installs software as root and sends
the secrets that go with it.

SSH is open to the internet, by key only. Putting it behind the mesh could remove
the way in when the mesh, or the cluster that runs its server, is what broke. The
administrator's key has a file of its own, apart from the one Pulumi signs in with,
so a mistake in it cannot lock the deploy out (`createAdminSshAccess`).
`createKeyOnlySsh` refuses passwords on sympathy and kratt whatever their images and
providers set, and runs after that key is in place.

MPTCP is off on every node, since Go daemons accept it by default and nothing uses
it. A unit that loads something at boot, before the network, needs
`DefaultDependencies=no`: with the default ones it forms a cycle with cloud-init,
and systemd can break the cycle by leaving the box without a network.
