# NetBird

NetBird is the mesh between sympathy, kratt, lady and the owner's devices. It
carries pod traffic between the nodes and the hop to an exit. The server and its
dashboard run on sympathy at https://bird.blit.cc, and every node runs the client
as a systemd unit. How the cluster uses it is in
[architecture.md](architecture.md#the-mesh); restoring its state is in
[recovery.md](recovery.md#netbird).

| Host | NetBird address | Kubernetes address |
| --- | --- | --- |
| sympathy | 10.91.5.143 | 10.99.0.1 |
| kratt | 10.91.10.115 | the same |
| lady | 10.91.195.101 | the same |

## Changing a rule

The account's groups, policies and routes are declared in
`packages/netbird/src/account.ts`, a Pulumi project of its own that CI applies on
every run of `main`. Preview a change by hand before merging it, since a pull
request's plan covers only the main stack:

```sh
mise run netbird:account preview --diff --refresh -s main
mise run netbird:account up --refresh -s main
```

The dashboard is for emergencies: the next run reverts a declared object to its
declaration. Setup keys, the members of the device groups and any account setting
that is not in `packages/netbird/src/settings.ts` are managed only there. The
settings are written through the API, since provider 0.0.11 resets those it does not
know. `env.NB_PAT` is the token of a service user with the Admin role, which is the
least that can write settings. It expires; make another under Team → Service Users
and store it with `mise run secret env.NB_PAT`.

- To retire an object, delete it in the dashboard and then from `account.ts`,
  before the next run. Everything is protected, so removing the declaration alone
  fails the run.
- An enabled policy or route that is not declared is reported as a warning and
  left alone. To adopt one, declare it under its name; the preview must show an
  import and no update.
- Do not add ports or posture checks to a declared policy in the dashboard. The
  preview does not show them, and the next update removes them.
- Do not give a declared group a network resource. The provider can then no
  longer update the group, and a server that enrols again is left out of it.
- Leave the `Default` policy off, never give a personal device a route to the
  cluster, and never masquerade one. A routed network bypasses the policies
  between peers, and Cilium identifies pods by their source address.

## Post-quantum key exchange

WireGuard's own key exchange would fall to a quantum computer, and traffic recorded
today with it. `pq_mlkem_mode` in `settings.ts` makes every client that supports it
mix in a key agreed with ML-KEM. NetBird calls the option experimental.

- The account's mode is a minimum. It overrides a client's own setting when that is
  lower, and cannot turn off what a client turned on itself, as the servers do when
  they enrol (`install-netbird.sh`).
- `permissive` connects to a client without ML-KEM as before. Between two that have
  it, nothing passes until the key is agreed, so a failed exchange cuts that pair
  off rather than falling back.
- Changing the mode restarts each client whose own mode it changes, and with it
  every connection that client has over the mesh.

On a server or a computer, `netbird status -d` says `Quantum resistance: true` for
each protected peer and gives the reason for the others.

To turn it off, set the value to `off` and apply. Deleting the line keeps whatever is
live, since undeclared settings are left alone.

## Adding or replacing a server

1. Add its name to `account.ts` before it enrols: to `Jaritanet servers` and
   `Jaritanet agents`, and to `Jaritanet VPN entries` if it is an entry. The agents
   group is what opens the API and its kubelet. Runs then fail, changing
   nothing, until it is a node. In the other order a run takes it out of the group
   its setup key gave it, and it cannot join.
2. Enrol it with a single-use key for the server group, passed on stdin to
   `/usr/local/sbin/jaritanet-netbird <name>` on the host. The k3s agent waits for
   the address.
3. Add the address to the `cluster` set in
   `packages/hetzner/scripts/netbird-routing.sh`, which every node needs. The
   deploy installs it: over SSH on the public hosts, and with a Job on lady. If the
   server is an exit, set `server` in `stack.ts` and add its port to `exitPorts`.
4. Run `mise run netbird:account up --refresh -s main`, then the checks below.

A host that enrols again gets a new address and leaves its old peer behind, so
delete that peer and repeat steps 3 and 4. A node that is deleted and joins again
can get another pod range: its pods are cut off while it still shows as Ready,
until step 4. A retired server leaves the cluster, `account.ts` and the
dashboard's routes together.

## Checking the mesh

```sh
mise run netbird:check-bootstrap   # sympathy alone: ingress, management, issuer
mise run netbird:probe             # every pod and node route uses wt0
mise run netbird:check-mesh        # Cilium health and full-size pod packets
mise run netbird:check-policy      # identity, policy and DNS, in a temporary namespace
mise run k3s:check-gateway         # the API and kubelets, from hosts and pods
```

On a node, `netbird status -d` shows the peers, `ip rule` and `ip route show table
7120` the routes, and `journalctl -u jaritanet-mesh` whether the Kubernetes ports
are open on `wt0`. That unit fails if NetBird's input chain is missing, and
nothing else reports it.

## When it is down

If a node's pods are Running and the node Ready, but nothing on other nodes
reaches them, look for its two rules at priority 104 in `ip rule`. The kubelet
reports over the API's public address, so neither status depends on the mesh. The
timer puts missing rules back and `journalctl -u jaritanet-mesh` says when it did.

Get in by [public SSH, or Tailscale for lady](recovery.md#getting-in). A deploy
does not use the mesh, so repair NetBird with one, or
[restore its state](recovery.md#netbird), then run `netbird:account up`. Until
the account's job passes, every push to `main` repeats the work since the last
green run.

If the [post-quantum exchange](#post-quantum-key-exchange) cut clients off, the
dashboard does not need the mesh: set Settings → Clients → Post-Quantum Key Exchange
to Off, then `pq_mlkem_mode` to `off` before the next run of `main`. Servers keep
the mode they enrolled with. On each, by public SSH or Tailscale, run `netbird down`
and then `netbird up --enable-pq-mlkem=false`.

If a rule cut something off, correct it in the dashboard, then in `account.ts`
before the next run of `main`. If a killed run left the project locked, wait until
nothing is running and use `mise run netbird:account cancel --yes -s main`.
