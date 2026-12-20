# JARITANET

[![CI/CD](https://github.com/radiosilence/jaritanet/actions/workflows/ci-cd.yml/badge.svg)](https://github.com/radiosilence/jaritanet/actions/workflows/ci-cd.yml)

Infrastructure-as-code monorepo for a single Hetzner VPS that runs its own Kubernetes cluster: public services behind Traefik with automatic TLS, and a censorship-resistant VPN, both as workloads in that cluster.

[NetBird](docs/architecture.md#netbird) runs on sympathy at `bird.blit.cc`.
Tailscale still carries cluster traffic while NetBird is evaluated.
[Change NetBird rules, test SSH or add Infuse](docs/netbird-access.md).
[Add a tiny PC from the home LAN](docs/tiny-pc.md).

## Architecture

One `pulumi up` creates the VPS, installs k3s on it, reads the kubeconfig back,
and deploys everything into the cluster it just built. There is no secret
round-trip and nothing for a human to rotate — the kubeconfig is an output of
the same program that consumes it.

The host runs k3s, tailscaled, NetBird and sshd. Xray, Hysteria2
and unbound are DaemonSets rather than systemd units; Traefik, the web services
and the MCP gateway are ordinary Deployments. `hostNetwork` is what lets the
VPN transports own the host's real ports while still being cluster workloads.
The gateway owns its Kubernetes address on `jnet0` before k3s starts.
Tailscale then routes that address and the pod ranges to the other nodes. See
[Gateway bootstrap](docs/architecture.md#gateway-bootstrap) for verification and rollback.

```mermaid
graph TB
    CLIENT["sing-box client"]
    VISITOR["public visitor"]

    subgraph vps["sympathy — Hetzner VPS"]
        subgraph host["host"]
            SSHD["sshd :22<br/>the way back in"]
            K3S["k3s<br/>jnet0 · 10.99.0.1"]
            TS["tailscaled<br/>tailnet relay and routes"]
        end

        subgraph k8s["k3s cluster — Cilium CNI"]
            subgraph entry["VPN transports (DaemonSets, hostNetwork)"]
                XR["Xray VLESS-REALITY<br/>tcp :443"]
                HY["Hysteria2<br/>udp :443 / :3478 / :4500"]
                UB["unbound<br/>127.0.0.1:53 — client DNS"]
            end

            TR["Traefik<br/>TLS + routing, hostPort 8443"]
            subgraph apps["services"]
                BL["web services<br/>blit, koan, transmet, …"]
                MCP["mcp-gateway + hydra + postgres"]
                PROF["singbox-profiles"]
            end
            CD["coredns → 1.1.1.1<br/>pod DNS"]
        end
    end

    INET(("open internet"))

    CLIENT -->|reality| XR
    CLIENT -->|hy2| HY
    VISITOR -->|"HTTPS"| XR

    XR -->|"unmatched → 127.0.0.1:8443"| TR
    XR -->|"matched"| INET
    HY -->|"authenticated"| INET
    TR --> BL
    TR --> MCP
    TR --> PROF
```

Xray owns `:443` and decides per connection: a valid VPN client is proxied out;
anything else — a real visitor, or a censor's probe — is relayed to Traefik on
`127.0.0.1:8443`. So the cover traffic hiding the proxy is the genuine site.

**Two resolvers, deliberately.** unbound answers VPN clients, which reach it at
`127.0.0.1:53` *through* the tunnel, and forwards upstream over DoT — so no
lookup crosses a hostile network and none leaves the gateway in the clear.
coredns answers pods and forwards to 1.1.1.1. Merging them would route client
traffic into cluster service names.

See [`docs/architecture.md`](docs/architecture.md) for the topology, transport
choices and the `:443` multiplexing.

### The gateway is not optional any more

`gateway.k3s` (in `stack.ts`) is required, and the Hetzner provider reads its
token from `HCLOUD_TOKEN` in the `pulumi` item: the cluster runs on the VPS that
token provisions, so there is no cluster without it.

| | |
|---|---|
| Host | Hetzner CX33, Nuremberg (~EUR13/mo) |
| Cluster | k3s, the VPS as server and `lady` as agent, Cilium CNI |
| Storage | k3s local-path for PVCs; static local PVs with node affinity for existing media |

A second node (`lady`, a Dell OptiPlex at home) joins as an agent by dialling
the VPS's public `:6443`. It is behind NAT with nothing forwarded, so it
registers its tailnet address and node-to-node traffic rides the tailnet. Media stays on its disk, which is what the static
PV's `nodeAffinity` is for: it pins the pod to the box holding the files.

## How It Works

0. **k3s** is installed on the VPS by the same `pulumi up`, which reads its kubeconfig back as a command output and builds the Kubernetes provider from it. **Cilium** is the CNI — k3s runs with `--flannel-backend=none --disable-kube-proxy`, so until Cilium is installed the node is deliberately `NotReady`.
1. **Traefik** terminates TLS using Let's Encrypt certs (DNS-01 via Cloudflare API) and routes by hostname, on hostPort 8443 because Xray owns 443.
2. **Cloudflare DNS** A records point service hostnames at the server's external IP.
3. **Deploys** trigger on push to `main` (package changes) or manual `workflow_dispatch` — there is no scheduled/cron reconcile.

## Topology configuration

The VPN topology is three bindings in `packages/infra/src/stack.ts`.

**`gateway`** — the single entry hub (a Hetzner VPS). Runs Xray (VLESS-REALITY,
`:443/tcp`), Hysteria2 (`:443/udp`), and the tailnet relay. This is
what clients connect *through*; `entry-select` picks the protocol.

**`entryNodes`** — further entries on boxes at other providers, joined to the
cluster as k3s agents over SSH. Their transports are the gateway's DaemonSets,
each node presenting its own REALITY identity with the shared credentials, so
an entry survives a block of Hetzner's ranges; see
[`docs/architecture.md`](docs/architecture.md), "Entry nodes".

```ts
export const entryNodes = z.array(EntryNodeConfSchema).parse([
  {
    name: "kratt",
    host: "185.194.53.190",
    country: "EE",
    installed: "2026-11-30",
  },
]);
```

**`exits`** — where your traffic *egresses* (`exit-select`). An exit is an
ss-rust server on the machine whose IP it presents. Every machine is one, so
any entry can leave by any of them. Entries reach it over the tailnet, so it
works on a box behind NAT with nothing forwarded.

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

- **`name`** is cosmetic — the picker tag (`exit-<name>`) and resource names.
- **`country`** puts its flag beside the tag in the picker.
- **`node`** selects the kubelet's `kubernetes.io/hostname` label. The exit
  starts when its host joins. The profile keeps every configured entry so
  automatic selection can probe them even during a rebuild. A manually chosen
  exit stays pinned to its host.
- **`server`** is that node's tailnet address — an address, not a name, because
  it resolves at the entry end of a detour where MagicDNS does not exist. It is
  *pinned, not stable*: a re-registration moves it, and the exit then dials
  nobody. Check `tailscale ip -4` on the host if that happens.
- **`port`** (the host port on the exit node) is derived from the name; set it
  only to resolve a rare hash collision.

**`edges`** — optional standalone entry boxes (hy2 + REALITY as systemd units),
outside the cluster, appearing in `entry-select`. An entry node does the same
job as a member of the cluster; see [`docs/architecture.md`](docs/architecture.md).

## Package Structure

One Pulumi program, assembled from packages that don't know it exists. A
component package describes a thing you could run anywhere; `packages/infra`
describes *this* deployment. Dependencies only ever point that way — nothing
imports `infra`, and the only sideways imports are `@jaritanet/k8s` and
`@jaritanet/remote`.

**`@jaritanet/hetzner`** — the machine

- **`k3s.ts`** — installs the k3s server over SSH, joins entry nodes as agents, and reads the kubeconfig back as a separate command keyed on the server rather than on the installer, so editing the install command does not churn the credentials the Kubernetes provider is built from; sets the kubelet's image garbage collection, so old releases' images do not fill the disk
- **`cilium.ts`** — the CNI, with `kubeProxyReplacement` (which is what makes `hostPort` work at all)
- **`vps.ts`** — firewall rules (hcloud, and ufw on boxes from other providers), the sysctls the transports need (BBR, UDP buffers), automatic patching and the journal cap
- **`upgrades.ts`** — system-upgrade-controller Plans that carry `k3s.version` to nodes Pulumi cannot reach
- **`tailnet-rule.ts`** — the DaemonSet that keeps Cilium's identity marks from tripping tailscaled's bypass routing

**`@jaritanet/vpn`** — the transports. DaemonSets on the entry-labelled nodes, `hostNetwork`

- **`xray.ts`** — VLESS-Vision-REALITY on tcp/443, one config per entry node: the gateway relays non-clients to Traefik, entry nodes to an external site
- **`hysteria.ts`** — Hysteria2 on udp/443 plus alt ports, one container each
- **`unbound.ts`** — the client-facing resolver on `127.0.0.1:53`, DoT upstream
- **`exit.ts`** — selectable egress exit node (ss-rust)
- **`singbox.ts`** / **`profiles.ts`** — builds each user's profile (`buildProfile`) and serves it from a Secret via `serve-from-env`; the routing table *is* the content, so a rotated slug stops existing rather than lingering as a stale file
- **`*-systemd.ts`** — the same transports installed over SSH, still used by edges, which have no cluster, and `tailscale-systemd.ts`, which the gateway uses too. They take an SSH connection and opaque `dependsOn` rather than a typed server, so nothing here depends on a cloud provider

**`@jaritanet/metrics`** — the history

- **`metrics.ts`** — VictoriaMetrics single-node for storage, node-exporter and `vmagent` as DaemonSets, Grafana on top as an ordinary relying party of Hydra. Not kube-prometheus-stack: the gateway carrying this also carries the control plane, Cilium, Traefik, two VPN transports, Hydra and Postgres, and `vmsingle` answers the same PromQL at roughly a quarter of the memory
- **`scrape.ts`** — what one agent scrapes: its own node, and nothing else. A central scraper reaching across to the home box turns every residential-uplink blip into a hole in the graphs, where a local scrape plus a buffered remote-write replays it
- **`dashboards.ts`** — an overview, then disks, nodes, and ingress and policy. The overview is what Grafana opens on and the only one meant to be needed: six tiles, each the worst case across the estate and each naming what it belongs to, picked from where this estate actually breaks — USB-enclosed mechanical disks, memory ceilings that have already killed things, a residential uplink carrying pod traffic, a certificate that renews itself or silently does not, and NetworkPolicies never verified under Cilium. Built here rather than pasted in as exported JSON, so the queries are the diff

**`@jaritanet/ingress`**, **`@jaritanet/dns`**, **`@jaritanet/k8s`**, **`@jaritanet/remote`**

- **`ingress.ts`** — Traefik Helm chart and IngressRoutes
- **`dns.ts`** — Cloudflare A records, Fastmail MX/DKIM, Bluesky ATProto, and CNAMEs for the projects on GitHub Pages under radiosilence.dev
- **`service.ts`** — K8s Deployment/Service/PV/PVC templates, plus the schemas and helpers the other packages share
- **`preamble.ts`** — `remotePreamble`, the shell every `command.remote.Command` opens with. Pulumi SSHes in the moment the box answers, so waiting for cloud-init and setting a dpkg lock timeout is the first thing on the wire — depending on nothing and on no cloud is what lets the `-systemd` transports and the k3s install share one copy

**`@jaritanet/blit`**, **`@jaritanet/groglog`**, **`@jaritanet/koan-site`**, **`@jaritanet/radiosilence-site`**, **`@jaritanet/sbr-site`** — static sites behind nano-web, each image built by its own repository and pinned to a commit. sbr.blit.cc also proxies sbr's OpenWrt feeds from GitHub Pages, where its releases publish them, without the routers' addresses, so routers reach only sbr.blit.cc

**`@jaritanet/home`** — anonymous read-only Samba and btrfs maintenance on the node holding the disks

**`@jaritanet/update-apps`** — the version updater, not part of the deploy: it moves each pin in `.github/tracked-versions.yml` to the component's latest published release, run by `update-apps.yml` through `mise run update:apps`

Published from other repositories and consumed as dependencies: `@radiosilence/mcp-gateway-pulumi`, `@radiosilence/mariastew-pulumi`, `@radiosilence/seanced-pulumi`, `@radiosilence/koan-pulumi`, `@radiosilence/koan-relay-pulumi`, `@radiosilence/transmet-pulumi` and `@radiosilence/dither-pulumi`.

**`apps/<x>/deploy/pulumi`** — an app's own chart, next to the app

- **`apps/auth`** — the login and consent provider Hydra delegates to
- **`apps/files`** — static nginx over a read-only mount
- **`apps/hysteria`** — upstream Hysteria2 with a file capability, so it binds :443 as nobody
- **`apps/ip`** — ip.blit.cc: the caller's address and where it is, as JSON, from DB-IP's free databases
- **`apps/koan-demo`** — koan's public demo, and the image of freely licensed music it plays
- **`apps/serve-from-env`** — a Secret of path → body, and a Deployment serving
  exactly those paths

The chart pins the app's own version and they release together, so the two live
in one directory. That is also what makes an app extractable: mcp-gateway and
mariastew both left as a directory, chart included. Deploy code for software
built somewhere else stays in `packages/`, because there is nowhere to extract
it to.

**`packages/infra`** — this stack

- **`main.ts`** — orchestrates everything; **`gateway.ts`** / **`edge.ts`** compose a Hetzner box with transports on it
- **`stack.ts`** — what jaritanet is: every value that is not a credential, as ordinary TypeScript
- **`services.ts`** — calls every cluster workload's constructor and publishes what they return
- **`secrets.ts`** — the only reader of the secrets `mise run pulumi` hands the program
- **`schemas.ts`** — the shapes that exist only because they are composed, with the defaults and cross-field invariants a type cannot express

Packages are imported as TypeScript source: Node resolves a workspace symlink to
its real path, which is outside `node_modules`, so type stripping applies and the
deploy needs no build step. They are `private` for now — publishing needs a `tsc`
emit and `@pulumi/pulumi` moved to a peer dependency.

## Secrets and state

Nothing secret is committed, not even as ciphertext, and nothing depends on
Pulumi Cloud. Every secret the stack uses is a field of the `pulumi` item in the
`JARITANET` vault in 1Password, and the state is in an R2 bucket whose
credentials are two more of those fields. `mise run pulumi` reads the item and
runs the Pulumi CLI with it, so every Pulumi command works through it
(`mise run pulumi -- stack history`), and a bare `pulumi` reaches nothing.

The item has two sections. `env` is exported as environment variables: the
providers' tokens, which they read from the environment themselves, the
bucket's S3 credentials, and `PULUMI_CONFIG_PASSPHRASE`, from which Pulumi
derives the key that encrypts secrets in the state (its salt is the one line of
`Pulumi.main.yaml`). `secrets` reaches `src/secrets.ts` as one JSON object,
keyed by field name. The item is one read however many fields it has, because
1Password limits how many requests service accounts make in a day, across the
whole account.

Set a secret with `mise run secret`, which takes the value on stdin so it
appears in no argument list and no shell history, or edit the item in the
1Password app; removing a field there unsets it.

```bash
mise run secret secrets.githubClientSecret       # type or paste it (hidden), then Ctrl-D
mise run secret secrets.koanApnsKey < AuthKey.p8
```

`mise run pulumi:bootstrap` makes everything this rests on and repairs whatever is
missing, so it is safe to run again: the vault and the item, the passphrase
(generated once and never replaced, since the state cannot be read without
it), the bucket, an account API token that reaches only that bucket's objects,
and the service account CI reads the vault with. It runs as you: `op` signed in
through the 1Password app, `cf auth login`, and `gh auth login`.

Every update's checkpoint is kept in the bucket under `.pulumi/history/`. A run
that dies mid-update leaves its lock under `.pulumi/locks/`, and a backend in a
bucket has no `pulumi cancel`: once nothing is running, delete that object.
CI's deploy writes the state only when it ends (`PULUMI_SKIP_CHECKPOINTS`),
because each write is the whole state; CLAUDE.md describes recovering from a
runner that died mid-deploy.

Service hostnames are plain values in `stack.ts`, not secrets. Every one
carries a certificate, so Certificate Transparency publishes it anyway, and
crt.sh lists every name under a domain in one query; docs and comments may name
hosts freely.

### GitHub Actions secrets

`mise run pulumi:bootstrap` configures the read-only deployment account.
Run `mise run pulumi:bootstrap-logins` as a vault and repository administrator
to provision the separate writer for generated logins. Its token is kept in
the operator's personal vault and the main-only `generated-logins` environment.
Run `mise run netbird:credentials seed` once to persist the keys in 1Password.
After deployment CI syncs the managed NetBird login. See
[NetBird recovery](docs/architecture.md#netbird-recovery) before destroying the gateway.

| Secret | Workflow | Purpose |
|---|---|---|
| `OP_SERVICE_ACCOUNT_TOKEN` | `ci-cd` (`preview`, `deploy`) | Reads the `pulumi` item: the state's credentials and every secret |
| `OP_LOGINS_TOKEN` | `ci-cd` (deploy only) | Creates Logins in `JARITANET-LOGINS` |
| `APP_PRIVATE_KEY` | `update-apps` | GitHub App key for version-bump commits (pairs with the `APP_ID` repo variable, passed as the action's `client-id`) |

A pull request's plan is in the `preview` job's log. Pulumi redacts only what
the program marks secret, and the logs of a public repository are public, so
in Actions `mise run pulumi` also registers every value it read with the
runner's masking.

### The `pulumi` item

Everything the deployment *is* lives in `packages/infra/src/stack.ts` as
TypeScript, and `secrets.ts` is the only thing that reads secrets.

| Field | Required | Purpose |
|---|---|---|
| `env.PULUMI_CONFIG_PASSPHRASE` | Yes | Encrypts the secrets in the state. Made by `mise run pulumi:bootstrap` |
| `env.AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | Yes | The state bucket, through an account token that reaches only its objects. Made by `mise run pulumi:bootstrap` |
| `env.CLOUDFLARE_API_TOKEN` | Yes | The Cloudflare provider's token, also handed to Traefik for the ACME DNS-01 challenge (DNS:Edit, Zone:Read) |
| `env.HCLOUD_TOKEN` | Yes | Hetzner API token, read by the provider. The cluster runs on the VPS it provisions, so this is not optional |
| `secrets.githubClientSecret` | Yes | The OAuth app the identity provider authenticates people against |
| `secrets.ubuntuProToken` | No | Ubuntu Pro, for kernel livepatch. Unset = patching and reboots still happen and only livepatch is skipped |
| `secrets.vpnUsers` | No | Per-user VPN roster (RBAC). Comma-separated; trailing `+` = admin, e.g. `jc+,guest1`. Unset → single implicit owner-admin. Admin = hy2 + reality, all exits, tailnet; guest = reality-only, direct egress, no tailnet |
| `secrets.tailnetAuthKey` | No | Joins the gateway and edges to the tailnet — enables the relay |
| `secrets.tailnetOauthClientSecret` | No | Manages the tailnet policy file as code. Unset = policy stays hand-managed |
| `secrets.slskUsername` / `slskPassword` | No | The Soulseek account slsk logs in with at start. Both or neither |
| `secrets.discogsToken` | No | Discogs token for slsk's importer |
| `secrets.acoustidClient` | No | AcoustID key for slsk's importer, which identifies folders by fingerprint when their tags are poor |
| `secrets.transmetPassword` / `transmetPullToken` | No | transmet's password and the `read:packages` token its private image is pulled with. Both absent → not deployed |
| `secrets.koanApnsKey` | No | koan's APNs key, to reach its iOS app while suspended |
| `secrets.telegramBotToken` / `telegramChatId` | No | Shared bot + chat: the profile server notifies on a URL rotation, mariastew on a download finishing, the btrfs scrub with its monthly result. Absent → none of them sends anything |

Everything else — the gateway's shape, the zones, the exits, the tailnet's
non-secret half, and every service — is stated in `stack.ts` and
`services.ts`, where the compiler checks it.

The profile slug is generated by Pulumi and rotated by
`gateway.credentialRotation` rather than held as a secret, so there is nothing
to set for it.

### Services

Every service is a function call in `packages/infra/src/services.ts`. There is
no `services` map and no `kind` union: that union existed so *data* could pick a
constructor, which is what a program does by calling one.

What each constructor returns is where it stands and, if it signs people in,
the OAuth client it needs registered. Publishing — the A record and the
IngressRoute — and client registration are then handled once, from what came
back, rather than per service. That is what keeps the redirect allowlist
honest: a service builds its redirect URI from the same binding it publishes
at, so the two cannot disagree.

A service is skipped rather than half-deployed when what it needs is missing —
mariastew and the MCP gateway both refuse to stand up without an identity
provider, since a write endpoint that cannot authenticate should not exist, and
Grafana has no local login form so one with nowhere to sign in is a page nobody
can open. The metrics collection half still deploys in that case: a store that
is filling is worth having either way.

CI does not join the tailnet. It reaches the API server on the VPS's public
`:6443`, so a tailnet outage cannot fail a deploy — which it repeatedly did.

### Enabling the gateway

The token comes from console.hetzner.cloud, under Project, Security, API Tokens.

```bash
mise run secret env.HCLOUD_TOKEN
```

Next deploy provisions the VPS, installs k3s on it and deploys everything into
it. Removing it does not fall back to anything: there is no cluster without the
box.

### Break-glass SSH

`ADMIN_SSH_KEY` in `stack.ts` is the public half, so it is committed rather
than held as a secret. It installs that key on the gateway and every edge, so `ssh root@<ip>` works. Only
worth having for one case: k3s failing to come up. Everything else — host files,
host networking, `systemctl` — is already reachable through a privileged pod
with `hostPID` and `nsenter`, and none of that exists without an API server. The
mechanism for adding a key is the broken thing at that moment, so the key has to
be there beforehand.

It arrives over SSH rather than through the server's `sshKeys` or `userData`,
both of which Hetzner applies only at creation: setting either would replace the
box, and with it the IP and the REALITY keypair every client profile carries.
Rotating the key is therefore a normal deploy.

The key lands in `/etc/ssh/admin_authorized_keys`, selected by an
`sshd_config.d` drop-in, never in the `authorized_keys` Pulumi authenticates
with — a mistake in that file locks the deploy out of the box it is deploying to.
Replacing a box reinstalls it: the resource is triggered by the server's id as
well as the key, so a rebuild cannot leave the new box without a way in.

### Automatic patching

Cloud images install security updates on their own and then leave them there:
`Automatic-Reboot` ships false, so a new kernel is downloaded and never booted.
Cloud boxes check for updates every two hours and reboot as soon as one needs
it, because a fixed nightly window plus apt's once-a-day schedule could leave a
published fix two days from running. Home nodes, which nothing on the internet
reaches, keep a 04:00 window. Stable-release updates (`-updates`) are installed
the same way; by default they are left for someone to run apt by hand, and
accumulate.

Cloud boxes boot upstream's stable kernel as built by
[Zabbly](https://github.com/zabbly/linux) rather than Canonical's. Ubuntu
26.04 shipped 7.0, a kernel upstream stopped maintaining within months, so its
fixes wait on Canonical's own backports; Zabbly builds each upstream stable
release within hours. The trade is trusting Zabbly's build machines and signing
key, whose fingerprint is pinned in `createMainlineKernel`; an apt pin admits
only the kernel images from that repository. Canonical's kernel stays installed
as the fallback, and the GRUB menu waits five seconds so it can be chosen from
Hetzner's console. A new build is booted once on trial and kept as the default
only if the node's Cilium agent reports healthy on it within fifteen minutes;
otherwise the box reboots onto the previous kernel and
`jaritanet_kernel_trial_failed` records the refusal. That is the failure a
kernel upgrade has caused here: 7.3 booted, and Cilium 1.20.0 could
not load on it. Moving to Debian 13 instead is planned in
#1768.

The token is from https://ubuntu.com/pro/dashboard.

```bash
mise run secret secrets.ubuntuProToken
```

Adds livepatch on top, which applies high and critical kernel CVE fixes to the
*running* kernel — closing the interval between a fix landing and the next
reboot, which is where local privilege escalation lives. The two are not
substitutes: livepatch covers neither userspace nor fixes that restructure
kernel data, and stops supporting a kernel that drifts too far behind, so
rebooting is what keeps livepatch working. Free for personal use on five
machines. Livepatch covers only Canonical's kernels, so on the cloud boxes,
which boot the mainline kernel, it applies to the fallback alone; it matters
for home nodes.

Rotating the token is not enough on its own — an attached box is never offered a
new one. Run `pro detach --assume-yes` on it first.

## Development

```bash
mise run setup       # Toolchain, dependencies and git hooks
mise run check       # Lint, actionlint, format, typecheck and test — in parallel
mise run lint:fix    # Lint and auto-fix
mise run fmt         # Format with oxfmt
mise run deps:audit  # Advisories and outdated dependencies, npm and Rust
mise run deps:bump   # Bump them; npm within the release-age gate
mise run pulumi -- preview         # Preview the stack
mise run pulumi -- up              # Deploy it
mise run pulumi -- stack history  # Any Pulumi command, with the secrets
mise run secret secrets.<name>    # Set a secret, from stdin
mise run pulumi:bootstrap        # Make or repair the state bucket, the vault and CI's service account
```

`check` declares the other checks as `depends`, so mise fans them out across its
job pool rather than running them in an order nothing requires.

Pre-commit hooks (via Lefthook) run oxlint, oxfmt and type checking, and
`cargo fmt` and `cargo clippy` for any crate with a staged `.rs` file.

## Automated Updates

The `update-apps.yml` workflow runs three times a day against `.github/tracked-versions.yml`.
A release
tag is never trusted alone: the registry is asked whether the image actually
published, including for entries already current, so a pin that stopped
resolving is reported rather than discovered at the next pod restart.

The containers built from this repo (`auth`, `serve-from-env`, `ip`, `files`,
`koan-demo`, `hysteria`) are tracked like any upstream: CI cuts `<app>-v<version>` when an
app's version changes, and the updater moves the pin once the image exists.

## Tailnet policy as code

The tailnet policy is the last line of defence for anything that reaches the
gateway. The gateway is a tailnet member so it can relay `100.x` over the
tunnel, so whatever it may reach, a bug in Xray or Hysteria may also reach —
grants contain that class of bug regardless of which layer above them is wrong.

The tailnet carries **pod traffic between nodes** and routes the gateway
address to agents behind NAT. Run `mise run k3s:check-gateway` to check the
API and kubelet ports from the hosts and their pod networks. The
policy is not a convenience path beside the cluster, it is the cluster's
dataplane, and that constraint is invisible from the admin console. It is the
sharper half of the argument for the policy living next to the code: a grant
that fails to permit the node pair does not degrade access, it **partitions the
cluster** — pods keep reporting healthy while traffic goes nowhere.

Managing it here is opt-in and cannot clobber an existing policy: the provider
refuses to modify a policy file it has not imported. Bringing it under Pulumi:

1. **Create the OAuth client.** Admin console → *Settings* → *OAuth clients* →
   *Generate OAuth client*. Tick **Policy File** with **write** access (read
   alone lets Pulumi import but not apply), and **Devices Core** with **write**
   access, which requires choosing a tag: pick the gateway's (`tag:server`). The
   deploy uses the device scope to give a rebuilt gateway back its tailnet name,
   deleting the device of the box it replaced (see docs/architecture.md); with
   read access alone every deploy succeeds except the one that rebuilds the
   gateway. The secret is shown once, so copy it there and then. Free on the
   Personal plan.
2. **Put the secret in 1Password**, not GitHub secrets, and the client id in
   `tailnet.oauth.clientId` in `stack.ts`:

   ```sh
   mise run secret secrets.tailnetOauthClientSecret
   ```

   Leave `tailnet.name` unset for now. `main.ts` constructs the resource only
   when both are present, so the credential sits inert until the policy file is
   ready to import — which is what keeps steps 2 and 3 from having to land in
   the same breath.
3. Set the tailnet name — the one in the admin console's top-left switcher
   (e.g. `example.com` or `tail1234.ts.net`), not the org display name — along
   with `tailnet.tagOwners` (who may apply tags) and any `tailnet.extraTags`
   advertised by nodes this stack does not provision, all in `tailnet` in
   `stack.ts`.
4. Import, so Pulumi adopts the existing policy rather than replacing it. Add
   `import: "acl"` to the resource's options in `tailnet-policy.ts`, make the
   generated output match the live policy exactly, run `pulumi up`, then undo
   both. Pulumi refuses the import if they differ, so a wrong guess fails loudly
   instead of overwriting the real one.

   **The import must precede the first deploy**, which inverts the usual order:
   merging deploys, and the provider cannot *create* a policy it has not
   imported, so merging first leaves main red with nothing CI can do about it.

   The bare CLI form (`pulumi import tailscale:index/acl:Acl tailnet-policy
   acl`) needs `--provider`, since the resource is built with an explicit
   provider and the default one holds no credentials.

### Changing it

The policy is **generated** by `buildTailnetPolicy` and emitted as JSON, which
is valid HuJSON — so edit the TypeScript, never the admin console. A console
edit survives until something refreshes and is then silently reverted; the
generated header says as much to whoever finds it there.

`tagOwners` is derived from the tags the fleet actually advertises, which
removes an ordering hazard rather than merely tidying up. A node cannot
advertise a tag the policy does not define, so pointing `gateway.tailnet.tag` at
`tag:gateway` used to mean defining the tag and moving the node as two deploys
in the right order. One config change now does both.

Tightening still has an order, because changing a node's tag moves it between
grants:

1. Generate a **second OAuth client**, `auth_keys` scope, tagged `tag:gateway`,
   and replace `tailnet.authKey` with its secret. A client can only mint keys
   for the tags it was created with, so reusing the existing one cannot work.
   Not a raw auth key from *Keys* → *Generate auth key*: those cap at 90 days,
   and the expiry drops the gateway off the tailnet — see [Secrets](#secrets).
2. Extend whatever grants reach the node via `tag:server` to cover
   `tag:gateway` **before** setting `gateway.tailnet.tag`. The node re-registers
   under the new tag on deploy and stops matching the old one the moment it
   does — including the grant carrying pod traffic.
3. Write grants naming what the tunnel is actually used to reach.

That last step is the trap, in two directions. The gateway is a *relay*, so
whatever it cannot reach, **you** cannot reach over the VPN either — the
question is not how locked down it can be, but what you actually use the tailnet
for. And the node pair carries pod traffic, so a grant that omits it takes out
the cluster rather than your convenience.

`tests` is what makes the second direction survivable: Tailscale validates it
before applying, so a partitioning grant fails `pulumi up` rather than
blackholing pods that all report healthy. The pod network is part of what it
asserts: pods reach each other across nodes as tailnet subnet routes, which the
policy's `autoApprovers` approve without a console step.
