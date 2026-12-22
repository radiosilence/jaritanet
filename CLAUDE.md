# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Philosophy

Code should be simple, elegant, and concise. Respect the "rule of three" - only add abstractions when you see the same pattern repeated three times. Keep implementations minimal and avoid premature optimization.

**Documentation:**

- Use docblocks to document functions and explain the why, not just what
- Avoid @param tags - document parameters directly in the description
- Be concise and information-dense
- Never use marketing speak or AI-style language
- Be factual and direct

## Overview

JARITANET is an infrastructure-as-code monorepo using Pulumi. One `pulumi up` provisions a Hetzner VPS, installs k3s on it, reads the kubeconfig back as an output, and deploys everything into that cluster — Traefik for TLS (Let's Encrypt via DNS-01) and hostname routing, the web services, and the VPN transports. Cilium is the CNI, so NetworkPolicies are actually enforced. Cloudflare provides DNS, and proxies only the names a CDN is meant to front: the XHTTP entry, and dïther's domain for its cache.


The same gateway also fronts a censorship-resistant VPN/proxy layer: Xray VLESS-REALITY and Hysteria2 share the VPS `:443`, entry nodes on other providers' boxes join the cluster as further entries, optional edge boxes add standalone entry points outside it, and an exit on every machine controls egress IP. The sing-box client profile is generated and distributed by the same Pulumi run.

## Common Commands

### Development

A task that runs one command is an entry in `mise.toml`'s `[tasks]`. Anything longer is an executable script under `mise-tasks/`, where a directory is a namespace (`mise-tasks/pulumi/bootstrap` is `pulumi:bootstrap`, and `_default` is the namespace's own task) and dependencies and `dir` are `#MISE` headers. Scripts are shell unless they need the workspace's TypeScript; code that does lives in a package with its tests and is run through that package's `bin`, as `update-apps` is. Every task that runs a workspace binary or imports a workspace package depends on `setup`, which installs when `node_modules` is older than the lockfile, so a fresh worktree needs no manual install.

- `mise run typecheck` - Type check every package
- `mise run test` - Run tests (vitest on Node — Pulumi needs Node's v8)
- `mise run lint` - Lint code with oxlint
- `mise run lint:fix` - Lint and auto-fix with oxlint
- `mise run lint:workflows` - Lint `.github/workflows` with actionlint, which runs shellcheck over the `run` scripts, and check that every workflow installing with aube authenticates first, can read packages, and passes the aube version `mise.toml` pins
- `mise run fmt` - Format code with oxfmt
- `mise run css` - Check auth's templates against the koan web kit (kit-check), then rebuild its committed stylesheet from the `koan-kit-web` crate's source after changing `apps/auth/styles` or a template
- `mise run fmt:check` - Check formatting with oxfmt
- `mise run pulumi -- <args>` - The Pulumi CLI with the stack's secrets from 1Password, and the only way to reach the stack, since the state's credentials are among them: `mise run pulumi -- preview`, `mise run pulumi -- up`. CI runs it too. On a laptop it needs `op` signed in through the 1Password app, and nothing else
- `mise run secret [<item>/]<section>.<name>` - Set a field of the `pulumi` item, or of `<item>`, (`secrets.<name>` or `env.<VARIABLE>`) from stdin, in place of `pulumi config set --secret`
- `mise run backups:setup` - Make or repair what the backups of NetBird and koan need: the R2 bucket with its lock and expiry, the encryption key in the Personal vault, the upload credential, and the GitHub environment `backup-freshness` reads. Safe to run again
- `mise run pulumi:bootstrap` - Make or repair everything Pulumi needs before it can run: the R2 state bucket and its token, the 1Password vault and passphrase, CI's service account, and the GitHub environments that hold CI's secrets. Each step looks before it makes anything, so it is safe to run again
- `mise run check` - Lint, actionlint, format, typecheck and test. They are independent, so mise runs them in parallel and a failure stops only its dependents.
- `mise run deps:audit` - Report npm and RustSec advisories and outdated dependencies, without changing anything
- `mise run deps:bump` - Bump the npm packages `aube outdated` reports (which respects `minimumReleaseAge`), refresh the lockfile for transitive advisories, and `cargo update` each Rust app. `@radiosilence/*` is left to `update-apps`, and `@types/node` stays on its node major. Cargo has no age gate, so read the lockfile diff
- `mise run update:apps --dry-run` - Report which tracked components have moved, without writing or committing anything

### Git Hooks

The project uses Lefthook for pre-commit validation:

- Runs oxlint with auto-fix on staged files
- Runs oxfmt formatting on staged files
- Runs type checking before commit
- Runs `cargo fmt` and `cargo clippy -D warnings` in every crate a staged `.rs` file belongs to

Installed by the root `prepare` script, which no-ops when `CI` is set. Hooks
exist for a working tree a human is about to push; a runner has none, and the
workflow that does commit (`update-apps`) passes `-n` so a hook
that somehow exists cannot abort a run that already did its work.

### Package Management

- Uses [aube](https://aube.en.dev) as the package manager and script runner (pnpm-style isolated `node_modules`, reads `aube-lock.yaml`)
- Every package declares its own dependencies; the root holds only tooling
- Run commands from root directory
- Build-script allowlist and supply-chain defaults live in `aube-workspace.yaml`
- aube is pinned to one exact version in `mise.toml`, and every `endevco/aube-action` step passes the same `version` (`mise run lint:workflows` checks it). Versions differ in how the lockfile writes workspace members, so a mismatch makes local installs and CI rewrite each other's lockfile

## Architecture

### Where a thing lives

**`apps/<x>` is source this repository builds, and its chart lives with it** at
`apps/<x>/deploy/pulumi`. They are one project: the chart pins the app's own
version, they release together, and when an app leaves for its own repository
the chart is part of the directory that goes — which is exactly how mcp-gateway
and mariastew left.

**`packages/<x>` is deploy code for software built somewhere else**, whether
upstream (Traefik, VictoriaMetrics, the transports) or another
repository of ours (blit, groglog, koan-site, radiosilence-site, sbr-site) — plus the two shared primitives, `k8s` and `remote`, and `update-apps`, the version updater's code.
Nothing here can be extracted, because there is nothing to extract it *to*.

### Packages

Components live in their own packages and know nothing about this deployment;
`packages/infra` is the only thing that knows what jaritanet is, apart from
`packages/update-apps`, which edits this repository's pins and is not part of
the deploy. Nothing imports
`infra`, and the only sideways imports are `@jaritanet/k8s` and
`@jaritanet/remote`, both of which are leaves.

- **`@jaritanet/update-apps`** — the version updater `update-apps.yml` runs through `mise run update:apps`: see App Version Updates below
- **`@jaritanet/k8s`** — Deployment/Service/PV/PVC templates and the primitives the others share (`ImageSchema`, `ResourcesSchema`, `sha256hex`). `ResourcesSchema` carries the sizing policy: requests from measured usage, generous memory limits, no CPU limits
- **`@jaritanet/remote`** — `remotePreamble`, the shell every `command.remote.Command` opens with: wait for cloud-init, then set a dpkg lock timeout apt honours on its own so the vendor installers inherit it. It has no dependencies and belongs to no cloud, which is what lets the `-systemd` transports and the k3s install share one copy without either depending on the other
- **`@jaritanet/vpn`** — the transports: Xray VLESS-REALITY, Hysteria2, `unbound`, ss-rust exits, and the sing-box profile builder. Xray and Hysteria2 each have a DaemonSet form and a `-systemd` form; `unbound` and the exits run only in the cluster. A `-systemd` form takes an SSH connection and opaque `dependsOn`, so it works on any reachable box rather than one cloud's server type
- **`@jaritanet/hetzner`** — the VPS, its firewall rules, network tuning, MPTCP off, Zabbly's mainline stable kernel in place of Canonical's (whose backports lag upstream), patching that installs and reboots within hours of a release, the AppArmor stacking sysctl containers need on 26.04, k3s over SSH, Cilium as the CNI, the scripts that put a NetBird client on a host (see docs/architecture.md), and the upgrade Plans that carry the k3s version to nodes Pulumi cannot reach
- **`@jaritanet/ingress`** — Traefik Helm chart, IngressRoute CRDs, and the redirect middleware. ExternalName Services are allowed as backends, for routes to a host outside the cluster (`Route.external`)
- **koan's push relay** — `@radiosilence/koan-relay-pulumi`, published from radiosilence/koan-push-relay at the relay's version, like séanced: `push.koan.rocks`, one replica pinned to the gateway with its revocation table in a host directory there. Its credentials are one Secret made here, the token and handle keys generated once and kept in state. Only Traefik may reach it, because the relay limits callers by the `X-Real-Ip` Traefik writes, and Traefik rate-limits each caller address before the relay sees it. It serves the sandbox gateway alone until registration requires App Attest. Its quotas are set here, generous for now; the "Push relay" dashboard is what it is doing, since it logs nothing about who it serves
- **koan** — `@radiosilence/koan-pulumi`, published from the koan repository at each release's version, like mariastew and séanced: a headless server over the media library, read-only, with GraphQL, Subsonic and MCP at its own hostname; koan is its own OAuth provider for MCP, so it is not behind the gateway. Users and the Subsonic secret are made with `koan auth setup` / `koan subsonic setup` in the pod; until then the public port refuses everything
- **`@jaritanet/blit`** (and **`@jaritanet/files`**, which lives with its app) — a container, its volumes and its image pin. No configuration surface: volumes, uids and pins are facts about this deployment rather than knobs, and every one of them was already fixed in a config block nobody varied. What they take is only what the estate owns — where they are published, and which machine holds the disks
- **`apps/koan-demo`** (`@jaritanet/koan-demo`) — koan's public demo at demo.koan.rocks: an image holding freely licensed music (`library.json`, built and fully tagged by `build.py`; `CREDITS.md`), and its Deployment, on the stack's one koan pin so the demo always runs the release prod does. The music is an image volume; the state lives in the container's writable layer and the container exits on the hour, so each restart is a fresh demo. Everyone signs in as demo/demo; the state is wiped on the hour
- **`@jaritanet/groglog`**, **`@jaritanet/koan-site`**, **`@jaritanet/radiosilence-site`**, **`@jaritanet/sbr-site`** — the same shape as blit: static sites behind nano-web, each image built by its app's repository on every commit to main and pinned to that commit. koan-site also answers kit.koan.rocks, the storybook of the kōan kit for web, which its image carries under `/ui`: a second route to the same workload through an `addPrefix` middleware, so it follows the same pin; ui.koan.rocks, its first host, redirects there. sbr-site also proxies sbr's OpenWrt feeds under `/openwrt/` from GitHub Pages.
- **`@jaritanet/home`** — what the node holding the disks runs for the house: anonymous read-only Samba as a DaemonSet on that node, and scheduled btrfs maintenance of its drives
- **transmet** — `@radiosilence/transmet-pulumi`, published from radiosilence/transmet: a comic reader whose image carries every page, so it needs no volume and runs on the VPS. Its password works without the identity provider, so sign-on is added when there is one rather than being a condition of deploying
- **metamuse** — `@radiosilence/metamuse-pulumi`, published from radiosilence/metamuse at each release's version, like séanced: music metadata from public sources behind one SQLite cache, on the VPS. kōan's server and the MCP gateway call it in the cluster without a key; metamuse.radiosilence.dev is a second port that asks for one, for kōan's apps. The key is generated and is the `metamuseKey` stack output. The cache can be lost: it fills again
- **dïther** — `@radiosilence/dither-pulumi`, published from radiosilence/dither at each release's version, like séanced: an image host at dither.win, on the VPS so the images people are sent do not depend on the home uplink. Its images and the copies of its database are on the VPS disk until it has a bucket, and uploads stop while that disk has less than 12 GiB free. Its accounts are its own, by invite, signed with a key the stack generates (`dither-signing-key`), so it needs neither the estate's provider nor Hydra; the first admin is made on `/setup` with the code its log shows while it has no account. Traefik limits each caller address before it reaches the pod
- **`@jaritanet/dns`** — Cloudflare A records, Fastmail MX/DKIM, Bluesky ATProto, the CNAMEs of the projects on GitHub Pages (`pagesSites` in `stack.ts`, each also named in its repository's Pages settings), and the cache settings for a proxied name
- **`apps/auth/deploy/pulumi`** (`@jaritanet/auth`) — the login and consent provider Hydra delegates to, and a Redis holding one nonce per login in flight. Shares Hydra's hostname, split by path
- **`@jaritanet/metrics`** — VictoriaMetrics single-node, node-exporter and `vmagent` as DaemonSets, and Grafana signed in through the estate's own provider. Each agent scrapes its own node and remote-writes, rather than one scraper reaching across the mesh to a residential uplink where a missed scrape is simply lost. Not kube-prometheus-stack: the operator, Alertmanager, kube-state-metrics and ~30 CRDs are monitoring outweighing the monitored on the box whose scheduler already refused a transport for lack of CPU
- **`apps/ip/deploy/pulumi`** (`@jaritanet/ip`) — ip.blit.cc on the VPS: the caller's address and its DB-IP geolocation as JSON. Only Traefik may reach it, because the address is the `X-Real-Ip` Traefik writes; its one egress is HTTPS to the public internet, for the monthly databases the process fetches itself
- **`apps/serve-from-env/deploy/pulumi`** (`@jaritanet/serve-from-env`) — a Secret of path → body, a Deployment serving exactly those paths, and the annotation that restarts it when the table changes. The caller keeps what the table *means*; this knows only that it is JSON
- **Extracted, and consumed as published packages** — `@radiosilence/mcp-gateway-pulumi`, `@radiosilence/mariastew-pulumi` and `@radiosilence/seanced-pulumi` (séanced, the Soulseek client and music library manager: shares and files into the music library on the file node). Each is published by the repository that builds the app, at that app's own version, so pinning the package says exactly which build runs and what image that is stops being this repository's business
- **`packages/netbird`** — the NetBird account's groups, policies and routes, as a Pulumi project of its own, applied by a job of its own: see [docs/netbird-account.md](docs/netbird-account.md)
- **`packages/infra`** — this stack. `main.ts` orchestrates, `stack.ts` says what jaritanet is, `services.ts` builds everything in the cluster and publishes it, `secrets.ts` is the only reader of the secrets, `gateway.ts` and `edge.ts` compose a Hetzner box with transports on it, and `schemas.ts` holds the shapes that exist only because they are composed. `checkout.ts` warns when the deploy is not running from a clean, current `main`: the plan is whatever the tree contains, so a branch that is behind reverts what main has and it lacks, which twice nearly downgraded mariastew as an incidental line in an unrelated diff

Packages are `private` and imported as TypeScript source — Node resolves a
workspace symlink to its real path, which is outside `node_modules`, so type
stripping applies and the deploy needs no build step. Publishing them is what
the version and `exports` fields are for; it needs a `tsc` emit and
`@pulumi/pulumi` moved to a peer dependency first.

### One Pulumi stack, and the NetBird account

Everything deploys in one `pulumi up` from `packages/infra/`, except the NetBird
account in `packages/netbird`. Its provider needs the management API that
`packages/infra` deploys, and a deploy refreshes every resource, so in one stack
an outage of NetBird would block its own repair. CI applies it after the deploy;
`mise run netbird:account <pulumi arguments>` runs it by hand.

### State in R2, secrets in 1Password

Nothing depends on Pulumi Cloud. The state is a DIY backend in the R2 bucket
that `backend.url` in `Pulumi.yaml` names, and every secret, the bucket's own
credentials included, is a field of the `pulumi` item in the JARITANET vault.
`mise run pulumi` (`mise-tasks/pulumi/_default`) is the way in: it reads the item, exports its `env`
section, hands its `secrets` section to `infra/src/secrets.ts` as JSON, and
runs the Pulumi CLI. CI uses
`OP_SERVICE_ACCOUNT_TOKEN`, a service account that can read that vault and
nothing more.

- **One read per Pulumi invocation.** 1Password limits service account requests per day for
  the whole account, so the secrets are fields of one item rather than items
  of their own, and a run costs one request however many there are. The task
  drops the token once it has them, so the program runs without it.
- **The state's secrets are encrypted with a passphrase** from the item, whose
  salt is the only thing in `Pulumi.main.yaml`. A lost passphrase leaves the
  state unreadable, which is why bootstrap refuses to make a second one.
- **Pulumi encrypts in the state, and redacts in its output, only what the
  program marks secret**, so a use site wraps each value in `pulumi.secret`.
  The Actions logs of a public repository are public, so in Actions the
  wrapper also registers every value with the runner's masking. A
  resource's id is never redacted, and some are generated values, so in Actions
  it accepts only arguments whose output has no ids: no `--diff` there.
- **An update that dies leaves the stack locked**, as an object under
  `.pulumi/locks/` in the bucket. Once nothing is running,
  `mise run pulumi -- cancel --yes -s main` clears it. Every update's checkpoint
  stays under `.pulumi/history/`.
- **CI's deploy writes the state once, at the end** (`PULUMI_SKIP_CHECKPOINTS`).
  A bucket backend rewrites the whole state on every save, four requests each,
  which made a deploy that changed nothing take four minutes. A deploy that
  fails still writes its state, and so does one stopped by the step's own
  40-minute `timeout`, which sends Pulumi SIGINT. A deploy cancelled by hand or
  killed with its runner writes nothing, so do not cancel one: the state stays
  as the previous deploy left it, and nothing in it says what the dead run did.
  Recovery is: clear the lock; then go through the dead job's log, whose
  `created` and `replaced` lines are what the state now lacks, and `pulumi
  import` or delete each, before deploying again. The next deploy's `--refresh`
  corrects what the run updated or deleted, but it cannot find what was created:
  a resource with a fixed name fails to create again, while an auto-named one,
  a `random` value or a command runs again without complaint, leaving a
  duplicate, a new value or a repeated side effect such as a Telegram notice.

### The stack is TypeScript

What jaritanet *is* lives in `infra/src/stack.ts` and `infra/src/services.ts`
as ordinary TypeScript. `packages/infra` is the instance, not the class, so it
can simply say what it runs — and the compiler checks the shape, the editor
completes it, and a value needed twice is one binding rather than two entries
that can drift. `infra/src/secrets.ts` is the only thing that reads secrets.

**Every service is a function call.** There is no `services` map and no `kind`
union; that union existed only so data could select a constructor, which is what
a program does by calling one. What every service shares — an address, and
possibly an OAuth client — is derived once in `services.ts` from what each
constructor returns, so publishing and client registration are still written in
one place rather than per service. That matters most for the redirect
allowlist: it is what stands between the identity provider and an open
redirect, and a service builds its redirect URI from the same binding it
publishes at, so the two cannot disagree.

**A package per deployable unit.** koan, files and blit are packages like
everything else — the answer to "should X be a package" is now yes, uniformly,
because a package is where a thing's deploy shape and its image pin belong
together. What a package does *not* hold is its own address.

**The schemas survive as a defaults-and-invariants layer, not a parser.** Each
constructor takes `z.input<Schema>` and parses its own arguments, so a call site
states only what it differs on and thirty defaults stay stated once. TypeScript
describes shapes; Zod is kept for the relationships a type cannot express —
that `k3s.version` and `k3s.ciliumVersion` are a tested pair, that no two
REALITY server names share a first label.

`packages/vpn/src/singbox.core.test.ts` runs the **real** sing-box binary (pinned to the oldest core the fleet is on, `MIN_CORE` in the test) over every profile shape via docker `check`. That is the only test that answers "will the devices accept this": sing-box's published schema cannot, since it always describes the latest release. A profile that fails to parse fails on every device at once, so this check belongs in CI rather than on the fleet. It is skipped without a docker daemon; CI has one.

### Service Flow

External traffic follows this path:
`https://hostname` -> gateway VPS -> Xray `:443` -> Traefik hostPort (TLS + routing) -> service

Without a gateway, Traefik serves directly via hostPort 443 and DNS points at the server's detected external IP.

### Identity

Ory Hydra is the authorization server and is headless: it delegates "who is this
person" and "do they consent" to whatever `URLS_LOGIN` and `URLS_CONSENT` point
at. Those pointed into mcp-gateway, which made mcp-gateway the login screen for
every client of that Hydra — invisible while it was the only one, and visible
the moment a second arrived. An unhealthy replica returning 502 on
`hydra get_consent` was intermittent login failures on `mariastew`, which has
nothing else to do with it.

`@jaritanet/auth` is now that provider and only that. It never learns which
application is being signed in to — Hydra carries that in the challenge and
redirects the browser to whichever client began the flow — so one instance
serves every relying party and adding one requires nothing at GitHub.

**One hostname, split by path.** Hydra keeps `/oauth2/*`, `/.well-known/*` and
`/userinfo` on the bare `Host()` rule; auth claims `/auth/*`, `/register`,
`/healthz`, `/` and `/assets/*` at a higher priority. `URLS_SELF_ISSUER` already
stood there, so which hostname issues tokens did not change — only which service
answers the challenges. Hydra itself is still deployed by `@radiosilence/mcp-gateway-pulumi`,
because moving it would move the database holding every registered client.
A NetworkPolicy limits Hydra's ports to named callers, passed in from
`services.ts` as `hydraCallers`: the admin API, which can accept a login for any
subject without authenticating the caller, admits only `auth` and the gateway;
the public API admits Traefik, transmet and the gateway. A new in-cluster
caller of Hydra has to be added there, or its requests are dropped.
`/register` has an IngressRoute of its own carrying a Traefik rate limit keyed
on the caller's address (an IPv6 caller's /64): registration is unauthenticated
and writes a client row per call, which nothing else bounds. It bounds a caller
with few addresses, not one with a pool of them.

**The allowlist is the gate, and an empty one refuses to boot.** Dynamic client
registration cannot be closed — Claude registers its own client — so a
registered client is assumed hostile. What makes that safe is that a client is
useless without a token and a token issues only to a login in `auth.github.allowed`.
That holds only for grants that pass through a login, so `/register` refuses any
grant type but `authorization_code` and `refresh_token`; Hydra's admin API would
otherwise create a `client_credentials` client that mints tokens from its own
secret.
Remembered sessions are rechecked on every skipped login and consent, against
the login in the session context; one that fails is rejected and its Hydra
sessions and tokens revoked, so removing a login takes effect at that person's
next sign-in rather than when the thirty-day session expires.
The gateway is the one service that accepts bearer tokens, and Hydra issues
tokens for every relying party, so the gateway accepts a token only when its
client is registered with the gateway's URL as an audience. `/register` sets it
on every client it creates (`GATEWAY_AUDIENCE`); first-party clients never get
it. The check is on the client registration rather than the token's audience
because Hydra copies a token's audience through every refresh, so a token-side
check would refuse every grant made before it.

**Every relying party gets an address, and both halves have to agree.** The
scope is `read:user user:email` and the claim comes from the primary *verified*
entry in `/user/emails` — `read:user` alone returns the public profile address,
which is usually null. `email` is in the client registration's default scopes as
well, because Hydra grants only what a client is registered for: a service asking
for a scope its registration lacks is refused with `invalid_scope`, which Grafana
reports as the provider denying the request, naming neither the scope nor the
claim. Grafana is what forced this — it refuses a login carrying no address at
all — but a bare `sub` was showing `github:12345` everywhere else too.

**The session is Hydra's.** Logins are accepted with `remember`, carrying the
upstream login in the session context, so signing in to a second service skips
GitHub entirely and restarting the provider logs nobody out. That is also why it
holds no session store: a Redis with no volume, carrying one ten-minute CSRF
nonce per login in flight, is the whole of its state.

**Registration is derived, not declared.** A service says only *that* it needs
auth — `oidc: { clientId, issuer }` — and `registration()` in
`infra/src/services.ts` turns that into a client whose redirect URI comes from
the hostname the service already publishes and whose secret the stack generates.
That is a security control rather than tidiness: the redirect allowlist is what
stands between the provider and an open redirect, so a generated list cannot
hold a typo, cannot keep an entry for a service that moved, and gives no service
a way to widen its own permissions. Exact matches only — a wildcard on a
hostname is how one forgotten subdomain becomes a token thief.

Each secret is generated once in `services.ts` and handed to both halves, so the
provider registering the client and the service authenticating with it cannot
disagree. That replaced mariastew's `mariastew-register-client` Job, which had
the service minting its own credential and posting it to Hydra's admin API —
each relying party knowing how identity works is the thing being removed.

### Key Components

- **Hysteria2** — QUIC/UDP transport with Salamander obfuscation; the fast, loss-tolerant daily-driver entry, on the gateway and every edge. Listens on `:443` plus `altPorts` (3478 STUN, 4500 IPsec NAT-T) as one process per port, because inspecting middleboxes block QUIC on 443 and VoIP-blocking regimes block 3478 — the client's urltest finds whichever survives. On the gateway it runs as nobody from `apps/hysteria`, whose binary carries `cap_net_bind_service` as a file capability; every container puts that one capability in its bounding set, because exec refuses the binary without it (edges run upstream's binary under systemd). Admin-only: auth is a per-admin `userpass` map (guests get reality only), obfs is one per server; both delivered inside admin sing-box profiles.
- **Xray (optional)** — When `gateway.xray` is set, Xray-core takes the VPS `:443` (VLESS-Vision-REALITY) and Traefik's https bind moves to local `:8443`. Traffic that doesn't match a client is relayed to `dest` (Traefik's `:8443`); matched clients are proxied out. One REALITY UUID per VPN user and entry (`email: <name>`), delivered inside that user's sing-box profile (see RBAC). `serverNames` is a list. Its first entry is `koan.rocks`, one of our own names that Traefik serves with a real certificate, so SNI, IP and certificate agree and a probe gets the real site. It is the only own name on the list: content filters pick what to TLS-intercept from the SNI's reputation category, and a mis-rated own-domain (blit.cc) gets every handshake forged. The rest are borrowed names China does not block (no Google, no VK). The client carries one outbound per name. `autoNames: "first"` keeps the gateway's automatic choice to koan.rocks and leaves the borrowed names to the picker, since on a hosting address they are what scans look for; kratt does the same with the name of the website it serves itself (`site` in `entryNodes`) (see docs/architecture.md, Hardening notes). `xray.xhttp`, off by default, adds a CDN-fronted XHTTP inbound that only sbr profiles dial (docs/architecture.md, "CDN-fronted XHTTP"), and `xray.xhttpRealityPort` (2053 on the gateway and kratt) a multiplexed XHTTP inbound with the same REALITY identity, also sbr-only ("XHTTP over REALITY").
- **sing-box delivery** — `@jaritanet/vpn` aggregates the primary + every edge into a per-user client profile (`buildProfile`, role-aware) and serves them with `createProfileServer`: a Secret mapping each user's unguessable path to their profile, served by serve-from-env. A rotated slug is a Secret update, so the old URL stops existing rather than lingering as a file to sweep. It notifies Telegram with each user's URL when the content hash changes, so unchanged deploys are silent: the `.sbr` profile's where one exists, since that is what users run, while the plain profile stays served for existing sing-box subscriptions. The notify script is piped to node over stdin rather than named as a file, because every input of a `local.Command` is a trigger and an absolute path made the checkout's location part of the resource — a deploy from a worktree announced a credential rotation that had not happened. It must therefore stay self-contained: a relative import has nothing to resolve against.
- **Traefik** — Ingress controller with built-in ACME. Handles Let's Encrypt certs via DNS-01 challenge against Cloudflare. Always binds hostPort 443 as fallback. It trusts PROXY headers from the pod range, because Xray's relay arrives from the node's `cilium_host` address, which Cilium picks at random from the podCIDR; a CiliumNetworkPolicy deny rule keeps pods themselves off that port, so only the host can claim a client address. Its Prometheus endpoint carries the router, service and entrypoint labels, which is the difference between per-route rates and one number for the whole estate.
- **Metrics** — Grafana opens on a triage page rather than on its own onboarding: the worst disk, the worst container, anything unmeasured, and the nearest certificate expiry, each coloured and named. Anything summed per pod excludes `container=""` — cAdvisor reports the pod-level cgroup alongside its containers under the same `pod` label, so a naive `sum by (pod)` reads double. Cilium exports its own counters and Hubble's flow metrics alongside, including `hubble_drop_total{reason="POLICY_DENIED"}` — the NetworkPolicies in this repo were decorative under flannel and are enforced under Cilium, and that counter is how the difference stops being a belief. Both metrics servers sit on the same hostNetwork agent pod, so they are scraped as static targets on the node rather than discovered from a `prometheus.io/port` annotation that can only name one of them.
- **Cloudflare** — DNS. A records pointing at VPS or server IP, plus Fastmail MX/DKIM and Bluesky ATProto records. Two names are proxied: the opt-in `xray.xhttp` hostname, and dïther's, which Cloudflare caches (docs/architecture.md, "dïther behind Cloudflare's cache").
- **Gateway** — Hetzner, authenticated by `HCLOUD_TOKEN` from the `pulumi` item in 1Password. `gateway.k3s` is required: the box provides the cluster.
- **Transports in the cluster** — the cluster runs on the gateway, so xray, hysteria and unbound are DaemonSets there rather than systemd units installed over SSH. All three are `hostNetwork` (they must own the host's real ports, see real client addresses, and treat `127.0.0.1` as the host's loopback), which is also why a DaemonSet: two replicas can never share a node, so "one per matching node" is the shape rather than something an update strategy has to work around. They select on the `jaritanet.radiosilence.dev/vpn-entry` node label (`VPN_ENTRY_LABEL`, read once and passed to both the gateway's `NodePatch` and every nodeSelector as a required argument, so they cannot drift apart), so `lady` joining the cluster does not make it a VPN entry. Xray and Hysteria2 are also one DaemonSet and one Secret per entry, pinned to the node by name, because an agent can change its own labels and the pod brings that entry's credentials with it. Their keys and passwords are Pulumi-held rather than minted on the box: an on-box secret cannot follow a rescheduled pod, and reading one back over SSH is the coupling the move exists to remove. The `-systemd` variants stay for the edges. The NetBird client is the exception, a systemd unit on every node: an agent's k3s takes its NetBird address as `node-ip`, so the client must be running before the cluster it would otherwise run in. The gateway's `node-ip` is on `jnet0` instead, so the control plane starts with no mesh at all. Tailscale runs only on `lady`, for emergency SSH (`recovery-access.ts`).
- **k3s upgrades** — Rancher's system-upgrade-controller, deployed from its pinned release manifests, plus a server Plan and an agent Plan both reading `k3s.version`. Reach comes from cluster membership rather than a route to the box, which is the only thing that works for a node joined from a cloud-init seed: Pulumi never created it, holds no key for it and has no address for it, so break-glass SSH does not help either. The server Plan cordons rather than drains — the gateway is the only server, so a drain would evict the cluster to nowhere — and agents drain, which leaves the DaemonSet transports running. `k3s.version` and `k3s.ciliumVersion` reach the fleet by separate paths (Plan vs Helm) and must pair, so `CILIUM_K8S_SUPPORT` in `@jaritanet/hetzner` encodes Cilium's tested Kubernetes ranges and `K3sConfSchema` fails to parse a half-bump — a red preview instead of a cluster that comes up healthy and moves no packets. The version updater moves each to the newest patch of its pinned minor; a minor moves by hand, in `infra/src/versions.ts` and the entry's `tagPrefix` together.

## GitHub Actions

### CI/CD (`ci-cd.yml`)

One workflow for pull requests, pushes to `main` and manual runs, in two halves
so CD ships what CI built in the same run.

**CI runs per domain.** `changes` works out from the diff which domains a change
touches: `ts` (lint, format, typecheck, tests and the sing-box profile check),
`deploy` (the Pulumi program and everything it imports), `styles` (auth's
compiled stylesheet: `mise run css` checks the templates with kit-check,
rebuilds it from the kit crate's source, and compares the result with the committed `apps/auth/assets`), and one per container (`auth`, `serve_from_env`, `ip`, `files`,
`koan_demo`, `hysteria`, `backup`). `deploy`, `ts` and `styles` are outputs
of `changes`, and each job they gate runs under an `if:` on its output. The
container domains are not outputs: they select which apps enter the `rust`,
`binaries` and `images` matrices, and those jobs run when their matrix is not
empty. Either way, a skipped job means the change does not reach it, not that something was
missed. A pull request is diffed against its base; a push against the last
`main` commit whose run passed, so a push whose run was superseded or failed is
covered by the next. A manual run, a change under `.github/`, a push whose
last passed commit cannot be found, or a diff that cannot be worked out runs
everything. Markdown does not count for `ts` or `deploy`. A container counts
every file in its directory except its README, since an image may ship other
Markdown (koan-demo copies `CREDITS.md`).

`aube-lock.yaml` and `mise.toml` are shared by every domain, so they count only
where the change reaches: `.github/scripts/shared_inputs.py` follows the
lockfile's runtime dependencies from `packages/infra` through its workspace
links (a dev-tool bump, at the root or in a package's devDependencies, runs the
checks but not a deploy), and reads which mise tools and
tasks each domain's jobs install and run. If it fails, the change counts.

**Adding a domain** is an output of `changes`, an allowlist of paths in its
script (plus anything `shared_inputs.py` should follow), an `if:` on the jobs it
gates, and those jobs in `checks`' `needs`. A new container is not a domain of
that kind: it is one entry in the `apps` table there, with a `Dockerfile` in
`apps/<name>/`, and reaches its jobs through the matrices.

**`Checks` is the gate.** It needs every CI job, runs `if: always()`, and fails
on any result other than `success` or `skipped`. It is the only status the
ruleset should require, so jobs can be added, renamed or skipped without
touching branch protection.

**CD runs on `main` after `Checks`**, and never on a pull request:

1. **Deploy** — `pulumi up --refresh`, when the change reaches the stack. It
   is in a concurrency group of its own and is never cancelled: an interrupted
   update leaves the stack locked, and without a record of what it did (see
   "State in R2, secrets in 1Password"). For the same reason
   runs on `main` queue rather than cancel each other, which also keeps deploys
   in commit order; a run still waiting when a newer push arrives is superseded
   by it. A manual run, or a re-run of an older run, deploys only while its
   commit is still `main`'s head, so it cannot roll back a newer deploy.
   `deleteUnreachable` on a manual run drops Kubernetes resources whose
   cluster is gone.
2. **Promote** — each container CI built is pushed in CI as
   `sha-<commit>`, in parallel with the checks; CD moves `main` and `latest` onto
   it when this commit descends from the one `main` holds (its revision label),
   so they only move forward. Nothing deploys a commit tag.
3. **NetBird Account** — `pulumi up` of `packages/netbird`, after Deploy on
   every run whatever Deploy's result, since a node's pod range changes without a
   commit. Nothing depends on it. It leaves the account alone when `main` has
   moved past its commit.
4. **Release** — see below.

**Production secrets are for `main` only.** The 1Password token belongs to the
`production` environment and the updater's App key to `update-apps`, and each
environment admits only `main`, so no job of a pull request can use either.
`mise run pulumi:bootstrap` makes both and their branch rules.

So a pull request has no plan. `infra/src/protect.ts` lists what a deploy refuses
to replace or delete, and says how to do it deliberately. For a change whose plan
is in doubt, run `mise run pulumi -- preview --refresh -s main` from its branch
before merging.

The only CI job with a write scope is `image`, whose `packages: write` pushes to
GHCR.

#### Containers

Each container is built only when its app changes; a pin bump in
`apps/<x>/deploy/` is a deploy, not a new image.

The Rust apps (`auth`, `serve-from-env`, `ip`) carry a `rust` job — fmt, clippy,
`cargo test` — on the floating `rust = "stable"` from `mise.toml`, where a compiler
bump breaking is the point. Alongside it, `binary` compiles the release build on
a runner of each architecture (`ubuntu-24.04`, `ubuntu-24.04-arm`) with the
toolchain that ships pinned. **The compile happens on the runner, not in the
Dockerfile.** A `cargo build` inside a Dockerfile is one atomic layer, so a
single crate moving in `Cargo.lock` recompiles all of them — measured on
`mariastew` at 168s of dependencies against 15s of its own code. Cargo's own
cache has the right granularity, and the only place it survives between runs is
the runner, under `Swatinem/rust-cache`. The image then only copies the binary
in: `image` assembles `dist/<arch>/<app>` and builds both architectures on one
runner, with nothing to emulate. The price is that these Dockerfiles do not
build from a bare checkout; each says how to reproduce the build locally. The
files image is nginx with one `RUN`, which runs emulated for arm64 and stays in
the registry layer cache.

Caches are written from `main` only (`save-if`). A branch's cache is invisible
to every other branch and still evicts from the repository's 10GB, which is how
`main` ends up cold. Docker's layer cache lives in GHCR (`:buildcache`), not the
Actions cache.

The containers are versioned and released from here, so the updater can track
them like any upstream. The version lives in each app's `Cargo.toml`, or
`apps/<app>/VERSION` for files, koan-demo, hysteria and backup; changing it is the release. `changes` decides once whether
each container releases: a push whose version differs from the last passed
commit's, when that version is not out yet (runs on `main` never overlap, so a
release whose run failed or was superseded is picked up by the next); or a
manual run on `main`, which releases any version not out yet
and is how a failed release is retried. The release then tags the image with the
version (and `<major>.<minor>`, `<major>` for a stable one), cuts
`<app>-v<version>` after the image exists, and the updater moves the pin. Tags
are output, not input — nothing reads one to decide what to build. Several
containers releasing from one repo is why tracked entries need `tagPrefix`:
"the latest release" is otherwise repo-wide.

### App Version Updates (`update-apps.yml`)

Checks three times a day for new releases of the components listed in `.github/tracked-versions.yml`. Uses a GitHub App token so version bump commits trigger `ci-cd.yml`.

It stays a workflow of its own because it is not part of the change pipeline: it produces commits rather than checking them. Its pushes reach `main` like any other, and `ci-cd.yml` checks and deploys them.

The workflow only supplies tokens; the work is `packages/update-apps`, with the decisions it makes — tag normalisation, image reference parsing, and whether an entry moved — isolated in `versions.ts` where they are unit tested. A release tag is never trusted on its own: the registry is asked whether the image actually published, including for entries already up to date, so a pin that stopped resolving is reported rather than waiting for the next pod restart to find it. An entry can also set `minimumReleaseAge`, in minutes, to leave a release alone until it has been out that long.

A missing image fails the run only when it is the *pinned* one — that is a live deployment referencing something that no longer exists. A newer release whose image has not published yet warns and leaves the entry alone: several upstreams build their container separately from the release it tracks, so lag is their normal operation and there is nothing here to act on. Failing on it left the workflow permanently red, which costs the alarm rather than fixing anything.

Rewrites replace one quoted literal, the pin in a `versions.ts` or the dependency in a `package.json`, and refuse when the key is absent or appears twice, so a bump changes exactly one line and leaves the docblocks around it alone.

A base image this repository builds on (nginx under `apps/files`, upstream hysteria under `apps/hysteria`, Node under `apps/backup`) is a third kind of target: the `FROM` line in the Dockerfile, rewritten together with a patch bump of the container's `VERSION`. A Dockerfile change alone rebuilds the image under a version that is already released, so nothing would ship; with the bump, CI releases the new image and the container's own entry moves its pin on a later run, once that image exists.

## Container Services

- `apps/files/` - Nginx-based file server with CORS and compression
- `apps/serve-from-env/` - Serves `$ROUTES` (`{"<path>": <content>}`) and
  nothing else; static musl binary on `scratch`. Built for the sing-box
  profiles, whose paths are secret and whose bodies Pulumi already holds as
  strings — so there is no volume to mount and no file to go stale.
- `apps/ip/` - Answers `GET /` with the caller's address, and where it is, as
  JSON; static musl binary on `scratch`. Fetches DB-IP's City and ASN Lite
  databases (CC BY 4.0, no key) from download.db-ip.com each month and holds them
  in memory, so the image never ages a database; answers without a place until
  they arrive
- `apps/koan-demo/` - The music image koan's public demo mounts; built by `build.py` from `library.json`
- `apps/backup/` - Copies the state of NetBird or koan with SQLite's online backup, checks it, encrypts it with age and uploads it to R2. One TypeScript file that Node runs as it is, importing nothing outside Node; `tools/netbird/state.ts` checks a restored copy with the same function
- `apps/hysteria/` - Upstream's Hysteria2 image with `cap_net_bind_service` set on the binary as a file capability and `USER 65534`, so it can bind :443 on the host network without root. Its base is tracked by the version updater as a Dockerfile target
- `apps/auth/` - Hydra's login and consent provider; see `apps/auth/README.md`.
  Its pages are drawn with the `koan-kit-web` crate's components, with
  `askama_datastar` for the security headers, the fingerprinted stylesheet and
  the escaping guard. The stylesheet is Tailwind over the kit crate's source,
  compiled by `mise run css` into the committed `assets/app.css`, so building
  the binary needs neither Node nor Tailwind

## Node Provisioning Tasks

- **`mise run k3s:token`** - Prints the k3s join token, read off the control-plane node through the API. The token exists only on that box and nothing in the stack reads it back, so a privileged pod is the way in until SSH exists
- **`mise run seed`** - Builds the cloud-init seed drive that provisions a bare-metal node. A node is flashed with Ubuntu's cloud image directly rather than booted from an installer, which avoids betting on the boot order and BIOS password of a second-hand machine; the config arrives separately on a FAT32 volume labelled `CIDATA`, because macOS cannot write the image's ext4 root
- **`mise run lima:node`** - Joins a throwaway Lima VM to the cluster as a k3s agent, on NetBird so the control plane can reach its kubelet back. Exercises the agent join path without hardware

## Development Notes

- The stack is `packages/infra/`; every package has its own `tsconfig.json` and `package.json`
- **Use aube for package management and script running** — node 24 provides the runtime
- Type checking must pass before commits (Lefthook)
- oxlint handles linting, oxfmt handles code formatting
- The system runs on minimal hardware: one Hetzner VPS and a home node (`lady`, a Dell OptiPlex)
- No inbound ports on the home network — the home node joins the cluster outbound, over NetBird
- CI needs no mesh: the program builds its Kubernetes provider from the kubeconfig it reads off the gateway, which addresses the API server at the public IP on :6443
- Secrets live in 1Password; GitHub holds only the token CI reads them with
