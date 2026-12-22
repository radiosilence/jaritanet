# The NetBird account

`packages/netbird` declares the account's groups, policies and routes, one route
per node among them. CI applies it on every run of `main`, after the deploy. By
hand:

```sh
mise run netbird:account preview --diff --refresh -s main
mise run netbird:account up --refresh -s main
```

It is a Pulumi project of its own because every run needs the management API.
In `packages/infra`, an outage of NetBird would block the deploy that repairs
it. The state is in the same bucket. `env.NB_PAT` in the `pulumi` item is the
token of a NetBird service user with the Network Admin role. NetBird's tokens
expire: make a new one under Team → Service Users and store it with
`mise run secret env.NB_PAT`.

Account settings, setup keys and the members of groups of personal devices are
managed in the dashboard. Provider 0.0.11 resets the settings it does not know,
and creating a setup key takes the Admin role.

## Changing a rule

Edit `src/account.ts` and preview it by hand before merging, since a pull
request has no live preview. The dashboard is for emergencies: the next run
reverts a declared object to its declaration.

Everything is protected, so removing a declaration fails the run before it
changes anything. To retire an object, delete it in the dashboard and then from
`src/account.ts`, before the next run makes it again.

An enabled policy or route that is not declared is a warning with its id. It is
left as it is and the run stays green. Other groups, networks and DNS settings
are not looked at. To adopt a policy or route, declare it under the name it has.
The preview must then show an import and no update.

Do not narrow a declared policy in the dashboard with either of these. The
preview shows neither, and the next update to that policy, for whatever reason,
removes them:

- Ports, when its declaration has none. It goes back to every port.
- Posture checks.

Nor give a declared group a network resource: the provider then cannot update
the group, so a server that enrols again is not put back in it.

## Pod routes

Each server's `k3s-<node>` route carries its node's `spec.podCIDR`, read from
the cluster with the kubeconfig the main stack exports. A new range or a new
peer is written to the existing route. After rebuilding a node run `up` by hand,
since its pods are cut off until then.

The run fails, and changes nothing, unless the cluster's nodes are exactly the
servers in `src/account.ts`, each with one peer of its name:

- **A new server** goes into `src/account.ts` before it enrols. Runs then fail,
  changing nothing, until it is a node. The other way round, a run in between
  takes it out of the group its setup key put it in, and it cannot join.
- **A host that enrolled again** has two peers. Delete the old one.
- **A retired server** leaves the cluster, `src/account.ts` and the dashboard's
  routes together.

## Recovering

NetBird's state is backed up every day. Take another before a change to who can
reach the servers:

```sh
mise run netbird:state backup <gateway-ip>
```

- **A rule cut something off.** Correct it in the dashboard, then in
  `src/account.ts` before the next run of `main`.
- **NetBird is down.** The account's job fails. No other job needs it, but until
  it passes every push to `main` repeats the work since the last green run, the
  deploy included. Repair NetBird with a deploy, or
  [restore the backup](architecture.md#netbird-recovery) over public SSH, then
  run `up`.
- **A killed run left the state locked**, and every later run fails. Once nothing
  is running: `mise run netbird:account cancel --yes -s main`.
- **The dashboard is out of reach too.** Sympathy and kratt have public SSH, and
  lady has Tailscale, which does not depend on NetBird: see
  [Emergency SSH](netbird-access.md#emergency-ssh).
