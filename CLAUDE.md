# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

jaritanet is one Pulumi program that creates a Hetzner VPS, installs k3s on it, and
deploys public services and a censorship-resistant VPN into that cluster. The
[README](README.md) covers the layout, deploying and the secrets.

Read before changing the matching part:

- [docs/architecture.md](docs/architecture.md): the cluster, the mesh, the transports, REALITY's names, exits, hardening
- [docs/netbird.md](docs/netbird.md): mesh rules, adding a server
- [docs/recovery.md](docs/recovery.md): dead deploys, backups, the cluster's two tokens, getting in
- [apps/auth/README.md](apps/auth/README.md): sign-in, and why it is as strict as it is

## Writing code and docs

Keep code simple and concise. Add an abstraction only when the same pattern appears
three times. Docblocks say why, in the description rather than in `@param` tags.
Documentation is factual and direct, with no marketing language.

Each fact has one home. Put it in a docblock if it concerns one function, in
`docs/` if it joins several, and here only if every session needs it.

## Commands

A task that runs one command is an entry in `mise.toml`. Anything longer is a script
under `mise-tasks/`, where `mise-tasks/pulumi/bootstrap` is `pulumi:bootstrap` and
`_default` is the namespace's own task. A task that runs a workspace binary depends
on `setup`, so a fresh worktree needs no manual install. Scripts are shell unless
they need the workspace's TypeScript, which then lives in a package with its tests.

- `mise run check` - lint, workflow lint, format, typecheck and tests, in parallel. Each also runs alone: `lint`, `lint:workflows`, `fmt:check`, `typecheck`, `test`
- `mise run lint:fix`, `mise run fmt` - fix
- `mise run css` - check auth's templates against the kit and rebuild its committed stylesheet, after changing `apps/auth/styles` or a template
- `mise run pulumi -- <args>` - the Pulumi CLI with the stack's secrets, and the only way to reach the stack
- `mise run netbird:account <args>` - the same for the NetBird account's project
- `mise run secret [<item>/]<section>.<name>` - set a field of a 1Password item from stdin
- `mise run pulumi:bootstrap`, `mise run backups:setup` - make or repair the state, vault and GitHub environments, and the backup bucket and its keys. Safe to run again
- `mise run update:apps --dry-run` - report what the updater would move. Without `--dry-run` it commits and pushes to `main`
- `mise run deps:audit`, `mise run deps:bump` - report, and bump, npm and Cargo dependencies. Cargo has no release-age gate, so read the lockfile diff
- `mise run k3s:token` - the token agents join with. It is not the server token
- `mise run seed <device> <hostname>` - the cloud-init stick for a machine at home ([docs/tiny-pc.md](docs/tiny-pc.md))
- `mise run lima:node` - join a throwaway VM to the cluster as an agent. The NetBird account's run fails while the cluster has a node it does not declare
- `mise run netbird:check-bootstrap`, `netbird:probe`, `netbird:check-mesh`, `netbird:check-policy`, `k3s:check-gateway` - check the mesh

Tests run in vitest on Node, because Pulumi needs Node's v8. Type checking must pass
before a commit; the hooks in `hk.pkl` run it with oxlint, oxfmt and, for staged Rust, `cargo fmt`
and clippy.

aube is the package manager. Its one exact version is in `mise.toml` and every
`endevco/aube-action` step passes the same one, because versions write the lockfile
differently; `lint:workflows` checks it, and that every installing workflow
authenticates first. Every package declares its own dependencies, and the root holds
only tooling. The build-script allowlist and the release-age gate are in
`aube-workspace.yaml`.

## Where a thing lives

`apps/<x>` is source this repository builds, with its chart beside it at
`apps/<x>/deploy/pulumi`. The chart pins the app's own version, so they release
together, and an app that moves to its own repository takes its chart with it.

`packages/<x>` is deploy code for software built elsewhere, plus the shared
primitives. A package describes a component, its image pin and its volumes, and does
not know its own address. Only `packages/infra`,
`packages/netbird` and `packages/update-apps` know what jaritanet is, and nothing
imports `infra` but `tools/netbird/state.ts`, for the servers' host keys.

`packages/netbird` and `packages/update-apps` are not part of the deploy. The first
is a Pulumi project of its own because it needs the management API that
`packages/infra` deploys: in one stack, an outage of NetBird would block its repair.

Packages are private and imported as TypeScript source, so the deploy has no build
step. Schemas apply defaults and check what a type cannot, such as versions that have
to pair. A constructor takes `z.input<Schema>` and parses its own arguments.

A service is a function call in `packages/infra/src/services.ts`. The redirect
allowlist comes from the hostname a service is published at, and its OAuth secret is
generated once for both sides, so never write a redirect URI or a client by hand.

Resource policy is in `ResourcesSchema`: requests from measured usage, generous
memory limits, and no CPU limits, which only throttle.

## State in R2, secrets in 1Password

- The state is in an R2 bucket and every secret is a field of the `pulumi` item, read
  once per run, since 1Password limits a service account's requests per day.
- Pulumi encrypts and redacts only what is marked secret, so wrap each value in
  `pulumi.secret` where it is used.
- The Actions logs are public. `mise-tasks/pulumi/_default` accepts only a fixed set
  of arguments there; do not widen it.
- CI writes the state once, when the deploy ends. Never cancel a deploy or kill its
  runner: nothing then records what it did. The steps for one that died are in
  [docs/recovery.md](docs/recovery.md#a-deploy-that-died).
- Deploy from a clean, current `main`. A branch that is behind reverts what `main`
  has and it lacks; `checkout.ts` warns about it.
- `secrets.ts` refuses a field it does not know, so a field leaves 1Password before it
  leaves the code, and joins the code before 1Password.

## What breaks if ignored

Deploying:

- The text of a `command.remote.Command` is an input. Editing it, or a script it
  embeds, runs it again on the host, and `k3s-node-config` and `k3s-install` restart
  k3s on the only server.
- Make a command that configures a box with `createHostCommand`. A new server runs it
  again and a new host key does not. It takes no `delete` script, which Pulumi would
  run with the host key in the state, one that a reinstalled box no longer has.
- Any other command on a box needs the server's id as a trigger. `dependsOn` alone, or
  `replaceWith` when the deploy that replaced the server failed, leaves a rebuilt box
  unconfigured while the stack reports no drift.
- Open every remote command that installs packages with `remotePreamble`, which waits
  for cloud-init and the dpkg lock.
- `packages/infra/src/protect.ts` lists what a deploy refuses to replace or delete.
  Remove a line in one deploy and make the change in the next.
- The Kubernetes provider's `clusterIdentifier` is the server's id. Changing it replaces
  the provider and everything made through it, and without it so do new certificate
  authorities.
- Do not take the kubeconfig from the installer's output, or add the installer to its
  triggers, so that an edit to the installer leaves the provider alone. Its `dependsOn`
  on the installer stays, since a new box needs it.
- Changing `sshKeys`, `userData`, the image or the location replaces the gateway, and
  with it the address every client dials.
- The script `notifyProfileUrls` pipes to node has to stay self-contained: it has no
  path to resolve an import against, and naming a path would send a notice from every
  new checkout.

The cluster:

- k3s's and Cilium's minors move together, by hand, with their `tagPrefix`.
- Neither the agent token's file nor its drop-in may change by itself. k3s starts once
  more and then never again
  ([the cluster's two tokens](docs/recovery.md#the-clusters-two-tokens)).
- The gateway has to start with no mesh and no other node, so nothing in its boot may
  need NetBird, coredns or an agent.
- A workload on the host network, or with a host port, needs `maxSurge: 0`.
- A DaemonSet names the taints it tolerates. `operator: Exists` alone makes every
  deploy wait for a node that is down. One that spans nodes needs a `maxUnavailable`
  above the number of satellites, or its update stops at a dead one.
- Pin a pod that holds a secret or state with `nodeByName`, never by label.
- NetworkPolicies are enforced. Every new caller of a service needs admitting, and
  Hydra's callers are listed in `hydraCallers` in `services.ts`.
- Only the host may reach Traefik's 8443, since what connects there can state a
  client's address.
- The push relay's keys, like the other generated keys in `protect.ts`, stand behind
  what clients already hold. A new handle key is added beside the old one, never in its
  place.

The VPN:

- `blit.cc` is never a REALITY server name or the profiles' host, and the first server
  name on an entry is one it serves.
- A profile that does not parse fails on every device at once.
  `packages/vpn/src/singbox.core.test.ts` checks it with the real sing-box, pinned to
  the oldest core in use (`MIN_CORE`). It needs docker and is skipped without it. CI
  has it.
- The tun stack stays `mixed`, and the probe file stays off our own entries.
- An exit's `server` is a NetBird address that changes when its host enrols again.

The mesh:

- A server is added to `packages/netbird/src/account.ts` before it enrols, and its
  address to `netbird-routing.sh`.
- Pod routes go to servers only, and are never masqueraded.

lady is behind NAT and Pulumi cannot reach her. k3s upgrades arrive through the
upgrade Plan; NetBird's client and the host scripts are installed by hand. Never run
`retire-tailscale.sh` there: Tailscale is the way in when NetBird is down.

## GitHub Actions

`ci-cd.yml` handles pull requests, pushes to `main` and manual runs. `changes` works
out which domains a diff touches (`ts`, `deploy`, `styles`, and one per container),
and each job runs for its own. A push is compared with the last commit on `main` whose
run passed, so a superseded or failed push is covered by the next. `aube-lock.yaml` and
`mise.toml` count only where the change reaches, which
`.github/scripts/shared_inputs.py` works out. Markdown counts for neither `ts` nor
`deploy`. On `main`, a change under `.github/` runs everything.

`Checks` needs every CI job and passes when each succeeded or was skipped. It is the
only status the ruleset should require.

After `Checks` on `main`: Deploy, when the change reaches the stack; NetBird Account,
on every run; and for a container that changed, Promote, which moves its `main` and
`latest` tags to the image CI built, and Release, when its version changed. Runs on
`main` queue, and a running one is never cancelled; one still waiting is superseded by
a newer push. A manual run or a re-run deploys only while its commit is `main`'s head.

To add a domain, add an output and its paths to `changes`, an `if:` to the jobs it
gates, and those jobs to `Checks`' `needs`. To add a container, give it a
`Dockerfile` in `apps/<name>/` and add it everywhere `changes` names the existing ones:
the `apps` table, its flag, its `touches` line, the `jq` arguments and map, the `case`
that sets the flags, and `version_of` if it has a `VERSION` file. A new top-level directory is
invisible to CI until it is added.

Secrets are in environments that only `main` can use, except `preview`, whose one job
shows a pull request's plan. Do not add another job that needs one to pull requests; the
README lists them. Only collaborators may open a pull request, and that setting is what
makes the preview safe.

### Containers

Rust binaries are compiled on the runner, where the crate cache survives, and the
Dockerfile copies them in, so those Dockerfiles do not build from a bare checkout; each
says how to reproduce the build. Caches are written from `main` only.

The version in `apps/<app>/Cargo.toml` or `apps/<app>/VERSION` is the release. Changing
it on `main` tags the image, cuts `<app>-v<version>`, and the updater then moves the
pin. A manual run on `main` retries a failed release. A pin bump under `deploy/` is a
deploy and builds no image.

### The version updater

`update-apps.yml` runs `packages/update-apps` over `.github/tracked-versions.yml` and
commits to `main` through a GitHub App, so its commits start CI. It checks that a
release's image exists before moving a pin. It fails only when the image of a current
pin is missing; a new release without one is a warning.

Several components release from this repository, so an entry for one needs a
`tagPrefix`. `minimumReleaseAge` makes an entry wait. An entry with a `dockerfile`
moves the base image and bumps the container's `VERSION` in the same commit, without
which nothing would ship. An entry with `imageTag: main` pins the commit
of the newest main build that passed: to switch an app between that and its releases,
follow "Running a build of main" in `docs/architecture.md`. The key it rewrites has to appear exactly once in its file.
