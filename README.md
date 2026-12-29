# JARITANET

[![CI/CD](https://github.com/radiosilence/jaritanet/actions/workflows/ci-cd.yml/badge.svg)](https://github.com/radiosilence/jaritanet/actions/workflows/ci-cd.yml)

Infrastructure as code for a small Kubernetes cluster that runs public services
behind Traefik and a censorship-resistant VPN. One Pulumi program creates the VPS,
installs k3s on it and deploys everything into the cluster it made.

| Machine | What it is | What runs there |
| --- | --- | --- |
| sympathy | Hetzner VPS | Control plane, Traefik, VPN entry, sign-in, metrics, most public services |
| kratt | VPS at another provider | VPN entry only |
| lady | Dell OptiPlex at home, behind NAT | Media disks and the services that use them |

NetBird connects the three. Each of them is also a VPN exit.

- [docs/architecture.md](docs/architecture.md): how it fits together and why
- [docs/netbird.md](docs/netbird.md): changing a mesh rule, adding a server, checking the mesh
- [docs/recovery.md](docs/recovery.md): getting in when it is down, dead deploys, restoring backups
- [docs/tiny-pc.md](docs/tiny-pc.md): adding a machine at home
- [apps/auth/README.md](apps/auth/README.md): sign-in

## Layout

`packages/infra` is this deployment. `stack.ts` says what jaritanet is, `services.ts`
calls every service's constructor and publishes what it returns, `main.ts` orders it
all, and `secrets.ts` parses the secrets.

Nothing imports `infra`, and apart from `netbird` and `update-apps` the other packages
do not know about this deployment:

| Package | Contents |
| --- | --- |
| `hetzner` | The VPS and its hardening, k3s, Cilium, k3s upgrades, the scripts that put NetBird on a host |
| `vpn` | Xray, Hysteria2, unbound, the exits, and the client profiles |
| `ingress`, `dns` | Traefik and its routes; Cloudflare records and caching |
| `k8s`, `remote` | Helpers the other packages share |
| `metrics` | VictoriaMetrics, vmagent, node-exporter, Grafana, its dashboards and its alerts |
| `home` | Read-only Samba, and btrfs scrubs and snapshots, on lady |
| `blit`, `groglog`, `koan-site`, `radiosilence-site`, `sbr-site` | Static sites, each image built by its own repository |
| `askamastar-site`, `poi-site` | Sites that are programs: askamastar's docs with its example running, and a *Person of Interest* fan site. Each image built by its own repository |
| `netbird` | The NetBird account, a Pulumi project of its own |
| `update-apps` | The version updater |

`apps/<x>` holds source this repository builds, with its chart in `deploy/pulumi`
if it has one:

| App | Contents |
| --- | --- |
| `auth` | The login and consent provider Hydra delegates to |
| `backup` | Copies the state of NetBird, koan, dïther, séanced and the MCP gateway to R2, encrypted |
| `files` | nginx over a read-only directory |
| `hysteria` | Upstream's Hysteria2, able to bind 443 without root |
| `ip` | ip.blit.cc: the caller's address and location |
| `koan-demo` | koan's public demo and its music |
| `serve-from-env` | Serves the VPN profiles from a Secret |

The remaining services come as `@radiosilence/<app>-pulumi` packages from the
repositories that build them: koan and its push relay, séanced, mariastew,
mcp-gateway with Hydra, dïther, metamuse, transmet and tubele.

## Development

```bash
mise run setup       # toolchain, dependencies and git hooks
mise run check       # lint, workflow lint, format, typecheck and tests, in parallel
mise run lint:fix    # lint and fix
mise run fmt         # format
mise run css         # rebuild auth's stylesheet after changing its styles or templates
mise run deps:audit  # advisories and outdated dependencies
mise run deps:bump   # bump them; read the lockfile diff
```

The git hooks in `hk.pkl` lint and format before a commit, and CI type checks. `mise tasks` lists the rest.

## Deploying

A push to `main` runs CI and, once `Checks` passes, deploys what the change reaches.
A pull request that reaches the stack gets its plan in the log of its Pulumi Preview
job. To run one by hand, merge `main` into the branch first, or the plan reverts
whatever the branch lacks:

```bash
mise run pulumi -- preview --refresh -s main
mise run pulumi -- up --refresh -s main
mise run pulumi -- stack history -s main
```

`packages/infra/src/protect.ts` lists what a deploy refuses to replace or delete.
Changing one of those takes two deploys, as it explains.

Do not cancel a running deploy. [Recovery](docs/recovery.md#a-deploy-that-died) says
what to do after one dies.

A manual run of `ci-cd.yml` deploys `main` and retries a failed release. Its
`deleteUnreachable` option drops Kubernetes resources from the state when their
cluster is gone. Never use it for one that is only unreachable.

### Adding a service

A service is a function call in `services.ts` and a hostname in `stack.ts`. Each
constructor returns its address and, if it signs people in, the OAuth client it
needs. The A record, the route and the client registration follow from that. A
service whose credentials or identity provider are missing is left out rather than
deployed without them.

The key kōan's apps use for metamuse is the `metamuseKey` stack output. dïther's first
administrator is made at `/setup`, with the code its log shows while it has no account.

Hostnames are not secrets, since Certificate Transparency publishes every one.

Projects on GitHub Pages get only a DNS record (`pagesSites` in `stack.ts`). Remove
the name there before taking the site down, or another GitHub account can claim it.
Never give radiosilence.github.io a custom domain: sbr's package feeds are fetched
from it.

### Versions

`update-apps.yml` runs three times a day, moves each pin in
`.github/tracked-versions.yml` to the newest release whose image exists, and pushes
to `main`, which deploys it. `mise run update:apps --dry-run` reports what would
move. The containers built here are released by changing the version in the app's
`Cargo.toml` or `VERSION`.

An app can follow the builds of its `main` instead of its releases, as the kōan server
does: see [Running a build of main](docs/architecture.md#running-a-build-of-main).

k3s, Cilium, NetBird and NetBird's Terraform provider need a hand for more than a
patch: see [Upgrades](docs/architecture.md#upgrades),
[the mesh](docs/architecture.md#the-mesh) and `packages/netbird/src/versions.ts`.

## Secrets and state

Every secret is a field of the `pulumi` item in the `JARITANET` vault in 1Password.
The state is in an R2 bucket whose credentials are two of those fields, so a bare
`pulumi` reaches nothing: always use `mise run pulumi`. On a laptop that needs `op`
signed in through the 1Password app.

Set a secret from stdin, or edit the item in the app:

```bash
mise run secret secrets.githubClientSecret       # paste it (hidden), then Ctrl-D
mise run secret secrets.koanApnsKey < AuthKey.p8
```

`mise run pulumi:bootstrap` makes or repairs what this rests on: the vault, the
passphrase, the state bucket and its token, CI's read-only service account and the
GitHub environments. `mise run netbird:credentials seed` makes NetBird's keys. Both
are safe to run again. The passphrase encrypts the state's secrets, and without it
they cannot be read.

### The `pulumi` item

Fields under `env` become environment variables. Fields under `secrets` are parsed
by `packages/infra/src/secrets.ts`, which refuses a field it does not know: a new
field joins the code before the item, and an old one leaves the item before the code.

| Field | Required | Purpose |
| --- | --- | --- |
| `env.PULUMI_CONFIG_PASSPHRASE` | yes | Encrypts the secrets in the state |
| `env.AWS_ACCESS_KEY_ID`, `env.AWS_SECRET_ACCESS_KEY` | yes | The state bucket |
| `env.CLOUDFLARE_API_TOKEN` | yes | What the stack manages in Cloudflare. *Zone: Read*, *DNS: Edit*, *Zone Settings: Edit* and *Cache Rules: Edit* on every zone, and *Workers R2 Storage: Edit* and *Account API Tokens: Edit* on the account, for buckets and their keys. It never reaches the cluster |
| `env.CLOUDFLARE_TRAEFIK_TOKEN` | yes | Traefik's certificate challenges. *Zone: Read* and *DNS: Edit* on the zones it has hostnames in, and nothing else |
| `env.HCLOUD_TOKEN` | yes | Hetzner, from Security → API Tokens in its console |
| `env.NB_PAT` | yes | [The NetBird account](docs/netbird.md#changing-a-rule) |
| `env.NETBIRD_*` | yes | The NetBird server's keys and the hash of its owner's password |
| `secrets.githubClientSecret` | yes | The OAuth app people sign in with |
| `secrets.vpnUsers` | no | VPN users, comma-separated, `+` marking an administrator: `jc+,guest1`. Without it there is one administrator |
| `secrets.tailnetOauthClientSecret` | no | The Tailscale policy that allows emergency SSH to lady |
| `secrets.backupRecipient`, `backupAccessKeyId`, `backupSecretAccessKey` | no | [Backups](docs/recovery.md#backups), made by `mise run backups:setup`. All or none, and they need the Telegram bot |
| `secrets.telegramBotToken`, `telegramChatId` | no | Notices of new profile links, finished downloads, scrub results, failed backups and [alerts](docs/architecture.md#alerts) |
| `secrets.ubuntuProToken` | no | Livepatch |
| `secrets.slskUsername`, `slskPassword` | no | séanced's Soulseek account. Both or neither |
| `secrets.discogsToken`, `acoustidClient` | no | séanced's importer; metamuse asks Discogs with the same token |
| `secrets.transmetPassword`, `transmetPullToken` | no | transmet, which is not deployed without both |
| `secrets.koanApnsKey` | no | Push notifications to koan's iOS app, through the relay |
| `secrets.photowalkerClientId`, `secrets.photowalkerClientSecret` | no | photowalker's Strava app, for the service that signs its users in |

### GitHub Actions secrets

Each belongs to an environment that only `main` can use, except `preview`, which only
pull requests can. A pull request's preview runs its code with every credential the
stack has, so the repository must stay set to let only collaborators open one. A fork's
gets no preview. The repository is public and so are its logs: `mise run pulumi` masks what it
reads, and in Actions accepts only a fixed set of arguments.

| Environment | Secrets | Used by |
| --- | --- | --- |
| `production` | `OP_SERVICE_ACCOUNT_TOKEN` | `ci-cd`, to deploy and to apply the NetBird account |
| `preview` | `OP_SERVICE_ACCOUNT_TOKEN` | `ci-cd`, to preview a pull request that reaches the stack |
| `backups` | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | `backup-freshness` and `gateway-check` |
| `update-apps` | `APP_PRIVATE_KEY` | `update-apps`, to push. Generated in the GitHub App's settings and set by hand |

## Patching

The VPSes check for updates every two hours, each at its own minute, and reboot as
soon as one needs it. lady reboots at 04:00 if she has to.

sympathy boots upstream's stable kernel, built by
[Zabbly](https://github.com/zabbly/linux), since Ubuntu's lags behind it. A new
kernel is booted once on trial and kept only if Cilium is healthy on it within
fifteen minutes. A refused one shows as `jaritanet_kernel_trial_failed`.
`createMainlineKernel` in `packages/hetzner/src/vps.ts` explains the trade.

Livepatch covers only Canonical's kernels, so it matters for machines at home. An
attached machine is not offered a new token until `pro detach --assume-yes` has run
on it.
