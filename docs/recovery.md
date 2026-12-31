# Recovery

## Getting in

sympathy and kratt have public SSH, and lady, behind NAT, has Tailscale for SSH
and nothing else:

```sh
ssh root@46.224.208.89     # sympathy
ssh root@185.194.53.190    # kratt
ssh jc@100.74.66.121       # lady, from a Mac signed in to the tailnet
```

Neither path depends on NetBird or Kubernetes. On lady, keep Tailscale's subnet
advertisements empty and route acceptance off: it cannot carry the cluster's
traffic. `packages/infra/src/recovery-access.ts` holds its policy, and
`recovery-ssh.sh` in `packages/hetzner/scripts` the guard on the host. The guard
and the Tailscale client were installed by hand, so a reflashed lady needs both
again.

The key for the public hosts is the private half of `ADMIN_SSH_KEY` in
`packages/infra/src/stack.ts`. The deploy installs the public half on
the gateway, entry nodes and edges when the key or the box changes, since a key cannot
be added once the way to add it is broken.

With an API server, a privileged pod with `hostPID` and `nsenter` reaches the same
things. SSH is for when k3s does not start.

A box that does not come up on a new kernel can be started on the previous one
from Hetzner's console: the GRUB menu waits five seconds.

### Through Hetzner

These reach sympathy when its SSH does not answer, and need nothing from the cluster
or NetBird. Each needs a login to Hetzner's console, or `env.HCLOUD_TOKEN` from the
`pulumi` item for the API call named with it. None has been tried on sympathy.

| Way in | API call | What it needs |
| --- | --- | --- |
| Change the firewall | `set_rules` | sshd running, since it only lets connections through |
| Web console | `request_console` | A root password. Hetzner sets none on a server created with an SSH key, and neither does this repository, so reset it first |
| Reset the root password | `reset_password` | Linux running with the QEMU guest agent, which has not been checked. The password works at the web console only, since SSH refuses passwords |
| Rescue mode | `enable_rescue`, then `reboot` | A restart, so everything on the server is down meanwhile. It works when Linux does not boot. Use `reset` only if Linux does not respond to `reboot`: it cuts the power, and sympathy holds the databases. Log in at the web console with the password it shows, or over SSH if the firewall lets port 22 through, and mount the disk |

## Host keys

Deploys and `mise run netbird:state` connect to a server only when it proves a key
that `packages/infra/known_hosts` lists for it. A deploy uses the first line with the
server's name, and `ssh` accepts any of them. A server with no line stops the program
before it changes anything. One that shows another key stops it with
`host key mismatch` before a command reaches the server.

To read a key, run this on the server and put what it prints after the server's name
and a space:

```sh
cat /etc/ssh/ssh_host_ed25519_key.pub
```

Read it over a connection that is already trusted: SSH from a machine that knew the
server before, or the provider's console. A key fetched from the network, as
`ssh-keyscan` does, proves nothing until its fingerprint matches one read that way:

```sh
ssh-keyscan -t ed25519 <address> | ssh-keygen -lf -
```

What to do when a key changes:

- **sympathy is replaced**, or made again after it was lost. The deploy makes the new
  server and stops at its first connection. Read the new key as described below,
  replace the line and deploy again, which runs every command that configures it.
- **An entry node is reinstalled.** Replace its line and change `installed` in the
  same deploy.
- **A key is replaced by another of its type.** Deploys stop from the moment sshd
  loads the new key until the line is replaced. The deploy after that repeats its
  checks and configures nothing again.
- **A server moves to another type of key**, such as a post-quantum one. Let the
  server hold both, and add the new line under the old one. Move it to the top once
  Pulumi's command provider supports the type, and deploy. Then remove the old line,
  and after it the old key. The provider takes Ed25519 and ECDSA keys, and no RSA.
- **A new Hetzner edge** has no key until it exists. Copy another server's line under
  its name, and continue as for sympathy once the deploy has made it and stopped.

No way to read the key of a new sympathy has been tried. In the order to try them:

1. cloud-init prints the fingerprints on the console when a server first boots. Whether
   Hetzner's web console shows them has not been checked.
2. Boot [rescue mode](#through-hetzner), mount the disk and read the file under
   `etc/ssh` on it. Nothing runs on the new server yet, so the restart does no harm.
3. Run `ssh-keyscan` from two networks, such as at home and on kratt, and take the key
   if both print the same one. This is weaker, since someone close to the server can
   answer both. Until the line is replaced, no deploy reaches the server.

`k3s-kubeconfig` and `k3s-agent-token` are read once, and a new key does not read them
again: their next read checks it. `k3s-kubeconfig-check` compares the kubeconfig's
certificate authority with the server's in between, before the provider is used.

## Closing the Kubernetes API

Port 6443 on sympathy is public, because CI deploys through it and the agents join
through it. Close it when a flaw is announced that needs no credentials, until k3s is
patched. None of this has been tried.

In Hetzner's console, open Firewalls, then the one named `gateway-…`, and find the
inbound rule "k3s API server". Replace "Any IPv4" and "Any IPv6" with kratt's
`185.194.53.190/32` and lady's public address, and save. Do not delete the rule: Cilium
on both nodes reaches the API through it.

The same in bash or zsh, from a machine on lady's network with the VPN off, so that
`$IP` is lady's address:

```sh
export HCLOUD_TOKEN=$(op read op://JARITANET/pulumi/env/HCLOUD_TOKEN)
FW=$(hcloud firewall list -o noheader -o columns=name | grep '^gateway-')
IP=$(curl -4 -fsS -m 10 https://checkip.amazonaws.com)
echo "firewall '$FW', lady '$IP'"
```

Go on only if that shows one firewall and lady's address, which
`ssh jc@100.74.66.121 curl -4 -fsS https://checkip.amazonaws.com` prints from lady
herself. A wrong one cuts her off. `ip.blit.cc` runs on sympathy, so do not rely on it
here. The public rule goes only once the new one is in place:

```sh
[[ $FW =~ ^gateway-[0-9a-z]+$ && $IP =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] &&
  hcloud firewall add-rule "$FW" --direction in --protocol tcp --port 6443 \
    --source-ips 185.194.53.190/32 --source-ips "$IP/32" --description emergency &&
  hcloud firewall delete-rule "$FW" --direction in --protocol tcp --port 6443 \
    --source-ips 0.0.0.0/0 --source-ips ::/0 --description "k3s API server" &&
  echo "public rule removed" || echo "STOPPED: 6443 is still public"
```

Either way, check that the port is closed. If the emergency rule is listed and the
public one is still there, remove the public one in the console.

```sh
hcloud firewall describe "$FW"
```

The only sources it lists for port 6443 should be kratt's address and lady's. Then, from
another network, such as a phone's, with the VPN off:

```sh
curl -k -m 5 https://46.224.208.89:6443/ping
```

It should time out. Any answer, `pong` included, means that the port is open. Open one
of the websites from there too, since a network that cannot reach sympathy at all also
times out.

Hetzner keeps connections that are already open. If someone may be in, run
`systemctl restart k3s` on sympathy as well, which cuts them and leaves pods running.

Deploys, previews and the NetBird Account job fail while it is closed. So does
`kubectl` from anywhere but lady's network; use `k3s kubectl` over SSH, or the mesh:

```sh
kubectl --server https://10.91.5.143:6443 --tls-server-name 10.99.0.1 get nodes
```

The websites, the VPN, NetBird, running pods, backups, kratt and lady carry on. If
lady's address changes, she loses the API until the rule has the new one: what runs
there keeps its traffic, but new pods and policy changes do not work properly.

CI cannot reopen the port. It has no way to the cluster, so it stops before it changes
anything. Do not run it with
[`deleteUnreachable`](../README.md#deploying), which drops the cluster's resources from
the state. A deploy with `--refresh` from a machine that still reaches the API does
reopen it, unless it is given
`--exclude 'urn:pulumi:main::jaritanet::hcloud:index/firewall:Firewall::gateway'`.

To patch k3s meanwhile, change the version in the upgrade Plans on sympathy, and put
the same one in `versions.ts` before CI deploys again. Keep the leading `v`: without it
the upgrade's image does not exist, and sympathy stays cordoned.

```sh
k3s kubectl -n system-upgrade patch plan k3s-server k3s-agent --type merge \
  -p '{"spec":{"version":"v<version>+k3s1"}}'
```

To undo it, put "Any IPv4" and "Any IPv6" back as the rule's sources, then re-run the
failed run. After the commands above, which replace the rule, add it again and leave
the `emergency` one for the next deploy to remove:

```sh
hcloud firewall add-rule "$FW" --direction in --protocol tcp --port 6443 \
  --source-ips 0.0.0.0/0 --source-ips ::/0 --description "k3s API server"
```

## A deploy that died

Never cancel a running deploy. CI writes the state once, when the deploy ends. A
deploy that fails, or that the step's own 40-minute timeout stops, still writes
it. One cancelled by hand or killed with its runner writes nothing, and leaves the
stack locked with no record of what it did.

1. Once nothing is running, clear the lock:
   `mise run pulumi -- cancel --yes -s main`.
2. Go through the dead job's log. Its `created` and `replaced` lines are what the
   state lacks: `pulumi import` or delete each one before deploying again.
3. Deploy. `--refresh` corrects what the run updated or deleted.

The refresh cannot find what was created. A resource with a fixed name fails to
create again, while an auto-named one, a `random` value or a command runs again
without complaint, leaving a duplicate, a new value or a repeated side effect.

The state after each update is kept for 14 days under `.pulumi/history/jaritanet/` in
the state bucket, and `pulumi stack history` goes back as far. The current state, in
`.pulumi/stacks/jaritanet/`, never expires. Nor does the `.bak` beside it, which holds
the state before the last write and is the only past one left after 14 days without a
deploy. `mise run pulumi:bootstrap` sets the expiry.

To go back to an older state, with no deploy running, import one of those checkpoints.
Its name holds the time of the update, in nanoseconds. `CLOUDFLARE_ACCOUNT_ID` has to be
set as under [Backups](#backups).

```sh
umask 077
mise run pulumi -- stack export -s main --file "$PWD/current.json"
cf r2 objects list --bucket-name jaritanet-state --prefix .pulumi/history/jaritanet/main/
cf r2 objects get .pulumi/history/jaritanet/main/main-<time>.checkpoint.json.gz --bucket-name jaritanet-state |
  gunzip > older.json
mise run pulumi -- stack import -s main --file "$PWD/older.json"
mise run pulumi -- preview --refresh -s main
```

This changes what Pulumi remembers and nothing that it made. What was created after that
update is missing from the older state, so import or delete it as after a deploy that
died. Importing `current.json` undoes the step. Delete both files afterwards.

## A core node is down

A deploy refuses to start while a [core node](architecture.md#core-and-satellite-nodes)
is not Ready or the cluster does not answer for a minute or two, and changes
nothing. Once the node is back, re-run the failed run, or let the next push cover it.

If the repair is itself a deploy, run it by hand from a clean, current `main`. That
includes finishing the first deploy of a new gateway that stopped before Cilium was
installed, since a node without it is never Ready:

```sh
CORE_NODES_DOWN=warn mise run pulumi -- up --refresh -s main
```

It still waits for whatever is pinned to the missing node, and fails on that at the
end. If the cluster does not answer at all, `--refresh` fails too, so leave it out.

## A new cluster on the same server

An uninstall of k3s and a rebuild from Hetzner's console both keep the server's id, so
Pulumi sees no change. The commands that set k3s up do not run again by themselves,
nor do the agents' joins, and every deploy fails because the old cluster does not
answer.

1. Bump the tag of `k3s-kubeconfig` in `packages/hetzner/src/k3s.ts` and merge it, with
   the server's new [host key](#host-keys) after a rebuild. CI's deploy of it fails and
   changes nothing.
2. After a rebuild, run `systemctl stop k3s-agent netbird` on kratt and lady. NetBird's
   store went with the disk, and [no peer may connect](#netbird) until it is restored.
3. From a clean, current `main`, run the set-up commands again in the deploy that drops
   the old cluster's resources from the state. It leaves out kratt's join, and fails at
   the end on what is pinned to lady:

   ```sh
   command=urn:pulumi:main::jaritanet::command:remote:Command
   CORE_NODES_DOWN=warn PULUMI_K8S_DELETE_UNREACHABLE=true \
     mise run pulumi -- up --refresh -s main \
     --replace "${command}::k3s-node-config" \
     --replace "${command}::k3s-install" \
     --replace "${command}::k3s-agent-token" \
     --exclude "${command}::kratt-k3s-agent" --exclude-dependents
   ```

   After a rebuild, replace every other command that configures sympathy too, which
   `mise run pulumi -- stack -s main --show-urns` lists.
4. Restore the data. An uninstall takes only [the MCP gateway's Postgres](#the-mcp-gateway),
   whose volume is in k3s's own directory. A rebuild takes everything on sympathy:
   restore [NetBird](#netbird) first, run `systemctl start netbird` on kratt and lady,
   and then restore [the rest](#backups).
5. Save the new [server token](#the-clusters-two-tokens).
6. On lady, put the token from `/var/lib/rancher/k3s/server/agent-token` on sympathy
   into `/etc/systemd/system/k3s-agent.service.env`, and restart `k3s-agent`.
7. Merge nothing that deploys until lady is Ready, then re-run the deploy in CI. Before
   lady has joined, nothing refuses it. The deploy joins kratt, whose token has changed,
   and finishes what waited for either node.

All of step 3 belongs in one deploy. With the new tag but not
`PULUMI_K8S_DELETE_UNREACHABLE` it fails, or without `--refresh` reports success and
leaves the cluster empty. Never set that variable while the old cluster still runs: its
resources would leave the state and stay in the cluster.

Steps 3 and 7 were tried after an uninstall on a throwaway server, with a stand-in for
kratt's join. The rest has not been tried.

## Backups

A CronJob for each service below copies what could not be made again to the
`jaritanet-backups` bucket in R2 every day, checked and encrypted with
[age](https://age-encryption.org). They report a failure by Telegram and are silent
otherwise. The `backup-freshness` workflow reports each morning when a service's
newest copy is too old, or when the bucket nears the 10 GB that R2 gives away. The
bucket refuses to delete or overwrite an object for 30 days and expires it at 35.
`mise run backups:setup` makes or repairs the bucket, the key and the credentials.

A copy holds only what cannot be derived or fetched again, which comes to about 3 MB a
night for all five services and 105 MB in the bucket. Each one is complete, so it needs
no other copy, and whoever holds the bucket's key can delete none of the last 30 days'.
The most that can be lost is what changed since the last run, up to a day. An
incremental repository would store less, but it needs a password in the job that opens
every backup, where age needs only a public key, and it has to be able to delete, which
rules out [the lock](#agent-data-from-a-mac).

| CronJob | Holds | Leaves out |
| --- | --- | --- |
| `netbird-backup` | Peers, policies, accounts and the record of changes | The geolocation databases, which NetBird downloads |
| `koan-backup` | Accounts, keys, settings, playlists, play history, favourites, ratings and shares, and the tracks, albums and artists they name | The rest of the index, which [a scan](#koan) makes; covers, pictures and what koan looked up about the music; sign-ins; and the music |
| `dither-backup` | Accounts, albums and the record of each image | The images, which are in the `jaritanet-dither` bucket and nowhere else |
| `seanced-backup` | Bans, buddies, messages, open wishes, interests, rooms and the profile | History, statistics and logs, the library index, and the Soulseek login, which comes from the stack |
| `mcp-gateway-backup` | Saved MCP logins | Sessions, and Hydra's database |

Two keys cannot be made again:

| Key | Where | Without it |
| --- | --- | --- |
| The age private key | `jaritanet backup key` in the Personal vault | No backup can be read |
| `NETBIRD_STORE_KEY` | the `pulumi` item in `JARITANET` | NetBird cannot read its store, and every peer enrols again |

`cf r2 objects list --bucket-name jaritanet-backups` lists the copies. The `cf`
commands on this page need `CLOUDFLARE_ACCOUNT_ID` set to the account in
`packages/infra/Pulumi.yaml`'s `backend.url`. Nothing
records which version of a service made one, so restore onto that version or a
newer one.

`kubectl create job -n jaritanet --from=cronjob/<service>-backup <name>` makes a
copy now. For every service except NetBird, which has its own task, this unpacks one:

```sh
umask 077 && mkdir restore
cf r2 objects get <service>/<time>.tar.gz.age --bucket-name jaritanet-backups > copy.age
op read "op://Personal/jaritanet backup key/password" | age -d -i - copy.age | tar -xz -C restore
```

The copies hold password hashes and keys, so delete them afterwards. What each
service seals in its database opens only with its key in the stack's state, which is
in the `jaritanet-state` bucket. koan's key is in its copy instead.

To put a SQLite database back, outside a deploy, except koan's, whose key has to go
back [with it](#koan) before koan starts:

1. Stop the service with `kubectl scale -n jaritanet deployment/<service> --replicas=0`
   and wait for its pod to go.
2. In its directory, move aside the database and its `-wal` and `-shm`. An old `-wal`
   beside a restored database corrupts it.
3. Move the restored file in, give it the directory's owner, and scale back to 1.

| Service | Database |
| --- | --- |
| koan | `/var/lib/koan/koan.db` on lady |
| dïther | `/var/lib/dither/state/dither.db` on sympathy |
| séanced | `/var/lib/slsk/data/slsk.db` on lady |

### Agent data from a Mac

`agent-backups` is a [restic](https://restic.net) repository written from a Mac, not by
the cluster. The stack makes the bucket and a key for its objects, and gives them as the
outputs `agentBackupBucket`, `agentBackupEndpoint`, `agentBackupAccessKeyId` and
`agentBackupSecretAccessKey`. The repository's password is only in 1Password, and
without it no backup there can be read.

The bucket has no lock, so whoever holds the key can delete the backups. R2 counts a
lock's days from an object's upload, and restic keeps using the packs it uploaded
first, so a lock would expire on the data that every later snapshot needs. Meanwhile
restic would spend up to 15 minutes retrying each locked file it tried to prune.

## NetBird

```sh
mise run netbird:state backup <gateway-ip>            # run the job now
mise run netbird:state check netbird/<time>.tar.gz.age
mise run netbird:state restore <gateway-ip> netbird/<time>.tar.gz.age
```

`check` touches no host, so run it from time to time. Back up before replacing
sympathy and before changing who can reach the servers.

On a rebuilt gateway, restore after the Deployment exists and before any peer
connects, outside a deploy. An empty server can reject the identities the hosts
hold, and they then wait for a new enrolment. The restore checks the store key
before it stops the server and keeps the previous directory beside the new one.
Afterwards sign in and check the peers and policies. If the restored mesh fails,
stop the Deployment and move the previous directory back before starting it.

A copy has no geolocation databases, so the restore keeps those of the directory it
replaces. With none there, the server downloads them from `pkgs.netbird.io` as it
starts, and does not start if it cannot. `NB_DISABLE_GEOLOCATION=true` in its
environment starts it without them.

If `NETBIRD_*` fields are missing from the `pulumi` item, restore them from the
item's history before deploying over an existing mesh.

## koan

koan's keys are in its `auth` directory: in `server.key`, or in `ed25519.pem` alone in
a copy from before koan had the other. The app passwords and authenticator apps in its
database open only with the key they were sealed under. The key has to belong to the
database, so take both from one copy. To restore, outside a deploy:

1. Stop koan with `kubectl scale -n jaritanet deployment/koan --replicas=0` and wait for
   its pod to go.
2. In `/var/lib/koan` on lady, move aside `koan.db`, its `-wal` and `-shm`, `auth`,
   `config.toml` and `config.local.toml`, whichever exist.
3. Move in everything from the copy, and nothing from what was moved aside. koan would
   use an old `server.key` rather than the PEM in the copy.
4. As root, give the files to koan's user and close the keys to everyone else:

   ```sh
   chown -R 1000:1000 /var/lib/koan
   chmod -R u=rwX,go= /var/lib/koan/auth
   ```

5. Check that the music is mounted at `/mnt/kontent/music`.
6. Scale back to 1. A koan that has a `server.key` does not start on one that is not its
   database's.

koan scans the music as it starts. Until that ends, the library holds only the tracks
that a playlist, a play or a favourite names, and search finds nothing. The copy keeps
those tracks' rows, because everything people made refers to a track by its row's
number. The scan finds each file by its path, or by its tags if it has moved, and adds
the rest of the library around them. A file that is gone takes its plays and its places
in playlists with it, as on the live server, but koan removes nothing when much of the
library is missing.

Leave the `covers` directory where it is. koan files covers by an album's number, so it
drops them all when it starts on a copy and makes them again. It cannot tell the second
time the same copy is restored, so then delete what is in `covers` first.

After a restore everyone signs in again, except with an API key or an app password.
Tracks that nothing named get new identifiers, so the apps fetch the library's index
again, and koan looks up pictures and notes on artists and albums again over the
following days.

`packages/infra/src/backup.koan.core.test.ts` restores a copy of made-up data into the
koan that is deployed and starts it. It also fails, saying what to decide, when a new
koan has a table or a column of the index that the copy does not know of. Until
`apps/backup` follows, copies of that koan may not restore in full.

For a trial restore anywhere else, leave out `auth`, whose key makes tokens that the real
server accepts, and run `koan auth regenerate-keys` before the first start. koan may not
start with the key missing.

When the backup finds a key missing, damaged or not the database's, it uploads nothing
until that is put right. Leave koan running meanwhile, since it still has its keys and
may not start again without them. Move `auth` aside, put back the one from the newest
copy with the owner and modes above, and run the backup again. Its key is not the
database's if `koan auth regenerate-keys` has run since that copy.

A backup that passes shows that the key belongs to the database only when the database
has a verifier, the row in `koan_auth_sealing` that koan compares its key with. A server
that has not been upgraded to a koan with `server.key` has none.

Nothing else stands in for the right key. Another `ed25519.pem`, or a key koan makes
itself, opens none of what was sealed. If the right one is lost, `koan auth regenerate-keys`
makes new keys, deletes every app password and turns off every authenticator app.

## dïther

dïther keeps a copy of its database in its bucket, and at start replaces its own with
that one if that one is newer. If only sympathy was lost, start it with no database
and it restores itself. Use the backup when the bucket is gone too. The accounts and
albums return without their images. To go back to an older database while the bucket
survives, first raise the number in the restored file's `generation` table above that
of the bucket's `state/dither.db.gz`.

## The MCP gateway

The gateway and Hydra share one Postgres. From the first release of
`@radiosilence/mcp-gateway-pulumi` that contains
[radiosilence/mcp-gateway#189](https://github.com/radiosilence/mcp-gateway/pull/189),
each signs in as a user named after its database, `mcp_gateway` or `hydra`, and owns
the tables in it. Earlier packages, 0.23.2 among them, sign both in as the superuser
`mcpgw` and have no owners Job: there, leave out step 2 and load the dump as `mcpgw`,
the only user.

The owners Job makes the two users and gives each its database and tables. A deploy
runs it again only when its script or a password changes, so after a lost volume run a
copy of it:

```sh
job=$(kubectl get jobs -n jaritanet -o json |
  jq '.items | map(select(.metadata.name | startswith("mcp-gateway-postgres-owners"))) | first
    | {apiVersion: "batch/v1", kind: "Job", metadata: {generateName: "postgres-owners-again-"}, spec}
    | del(.spec.selector) | .spec.template.metadata = {labels: {app: "mcp-gateway-postgres-owners"}}' |
  kubectl create -n jaritanet -f - -o name)
kubectl wait -n jaritanet --for=condition=complete "$job" --timeout=2m
```

With Postgres running:

1. Stop the gateway:

   ```sh
   kubectl scale -n jaritanet deployment/mcp-gateway --replicas=0
   ```

2. If Postgres lost its volume, run the owners Job. The new server has both databases,
   empty, and neither user, and the next step and Hydra each sign in as one.
3. Load the dump, as `mcp_gateway`:

   ```sh
   sed -e '/^SET transaction_timeout = 0;$/d' -e '/^ALTER [^"]* OWNER TO mcpgw;$/d' restore/mcp_gateway.sql |
     kubectl exec -i -n jaritanet deployment/mcp-gateway-postgres -- psql -q -U mcp_gateway -d mcp_gateway -v ON_ERROR_STOP=1 --single-transaction
   ```

   Where `mcp_gateway` exists, never load it as `mcpgw`. Loading a dump runs functions
   that it defines, such as one in a `CHECK` constraint, and whoever had taken over
   the gateway's user could have planted one, which would then run as the superuser.

   The first pattern removes a setting that Postgres 16 does not know, written by the
   newer pg_dump. The second removes the lines that give the tables to `mcpgw`. A dump
   from before the gateway had its own user has them, and only a superuser can run
   them; without them the tables are `mcp_gateway`'s. Both match whole lines with no
   quoted name in them, since removing the end of a quoted name would have psql run
   what follows it.

   A load that fails changes nothing. Do not fall back to `mcpgw`: the gateway's
   tables need no further rights, so a permission error points to something the gateway
   did not make, such as an extension. Anything planted that does load keeps the
   gateway's rights, so after a break-in use a copy from before it.
4. Start the gateway:

   ```sh
   kubectl scale -n jaritanet deployment/mcp-gateway --replicas=2
   ```

Hydra's database is not backed up. If Postgres lost its volume, sign-in stays down
everywhere until Hydra's tables and clients are made again. The Job that makes the
tables signs in as `hydra`, so it needs step 2 first. It also runs once, so run a copy
of it, then restart Hydra, and then `auth`, which registers the clients as it starts:

```sh
kubectl get jobs -n jaritanet -o json |
  jq '.items | map(select(.metadata.name | startswith("mcp-gateway-hydra-migrate"))) | first
    | {apiVersion: "batch/v1", kind: "Job", metadata: {name: "hydra-migrate-again"}, spec}
    | del(.spec.selector) | .spec.template.metadata = {labels: {app: "mcp-gateway-hydra"}}' |
  kubectl create -n jaritanet -f -
kubectl wait -n jaritanet --for=condition=complete job/hydra-migrate-again --timeout=2m
kubectl rollout restart -n jaritanet deployment/mcp-gateway-hydra
kubectl rollout status -n jaritanet deployment/mcp-gateway-hydra
kubectl rollout restart -n jaritanet deployment/auth
```

Everyone then signs in again, and Claude's connectors have to be added again.

## The cluster's two tokens

k3s has a server token and an agent token. The server token admits further
servers, authorises the supervisor's administrative calls and encrypts the
datastore's bootstrap data: the cluster's CAs, its service account key and
`server/cred/passwd`. It stays on the gateway. The agent token only admits
agents. `k3s-node-config` makes it in `/etc/rancher/k3s/agent-token.secret` before
k3s first starts and names it in `config.yaml.d/50-agent-token.yaml`.

Neither that drop-in nor that secret may change by itself. Both decide what is in
`passwd`, which k3s compares with the copy in the datastore. It starts once with a
changed one, does not update the copy, and refuses every later start, the one
after an automatic reboot included. To change the agent token, write the new
secret, restart k3s, and at once run `k3s token rotate --new-token` with the
current server token, which saves `passwd` to the datastore. Until its own copy is
updated, an agent rejoins only on its client certificate, and only while its Node
object exists.

A copy of the datastore opens only with the server token of its time, which the
owner's Personal vault holds as "jaritanet k3s server token"; save it again
whenever it changes. A backup that can be restored is one set, taken with k3s
stopped: `db`, `cred`, `tls`, `token` and `agent-token` from
`/var/lib/rancher/k3s/server`, with `k3s` and `node` from `/etc/rancher`.

After an interrupted `k3s token rotate`, restore the set. Do not delete `passwd`,
which is what k3s's own error suggests: that allows one start and leaves the same
fault for the next.

## Upstream certificate authorities

unbound and `apps/auth` trust only the roots their one upstream uses, so a change
of CA there fails closed. DNS errors once the cache has expired, after a day, or
GitHub sign-ins fail. Replace `packages/vpn/src/unbound-roots.pem` or
`apps/auth/roots.pem` with the new CA's roots, rather than with a public bundle.
