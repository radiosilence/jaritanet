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

Every update's checkpoint is kept under `.pulumi/history/` in the state bucket.

## Backups

A CronJob for each service below copies what could not be made again to the
`jaritanet-backups` bucket in R2 every day, checked and encrypted with
[age](https://age-encryption.org). They report a failure by Telegram and are silent
otherwise. The `backup-freshness` workflow reports each morning when a service's
newest copy is too old, or when the bucket nears the 10 GB that R2 gives away. The
bucket refuses to delete or overwrite an object for 30 days and expires it at 35.
`mise run backups:setup` makes or repairs the bucket, the key and the credentials.

dïther's images are copied one by one under `dither-images/<date>/`: new ones each
night, and each again after 30 days, before its last copy expires. One deleted from
dïther is gone from the backups within 35 days.

| CronJob | Holds | Leaves out |
| --- | --- | --- |
| `netbird-backup` | Peers, policies and accounts | |
| `koan-backup` | Accounts, keys, playlists and play history | Covers, which koan fetches again, and the music |
| `dither-backup` | Accounts, albums and images | Uploads in progress |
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
in the other bucket.

To put a SQLite database back, outside a deploy:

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

If `NETBIRD_*` fields are missing from the `pulumi` item, restore them from the
item's history before deploying over an existing mesh.

## koan

Put `auth`, `config.toml` and `config.local.toml` back with the database, whichever
exist, moving the old ones aside first. For a trial restore anywhere else, leave out
`auth/`: its key signs tokens the real server accepts.

## dïther

dïther keeps a copy of its database in its bucket, and at start replaces its own with
that one if that one is newer. If only sympathy was lost, start it with no database
and it restores itself. Use the backup when the bucket is gone too. To go back to an older database while the bucket
survives, first raise the number in the restored file's `generation` table above that
of the bucket's `state/dither.db.gz`.

To put the images back, unpack the database's copy into `restore` as above, then
fetch the newest copy of each image it names. In bash:

```sh
key=$(op read "op://Personal/jaritanet backup key/password")
sqlite3 restore/dither.db "SELECT id FROM images" > ids
after=dither-images/
while page=$(cf r2 objects list --bucket-name jaritanet-backups --prefix dither-images/ --per-page 1000 --start-after "$after" | jq -r '.[].key')
  [ -n "$page" ]; do
  echo "$page"
  after=$(tail -n 1 <<< "$page")
done > copies
grep -F -f ids copies | sort | while read -r object; do
  file=${object#dither-images/*/} file=images/${file%.age}
  mkdir -p "$(dirname "$file")"
  cf r2 objects get "$object" --bucket-name jaritanet-backups < /dev/null > image.age
  age -d -i <(echo "$key") -o "$file" image.age
done
```

Load them into Garage's bucket with dïther's own command, which skips what is
already there:

```sh
kubectl port-forward -n jaritanet deployment/garage 3900 &
export AWS_ENDPOINT=http://host.docker.internal:3900 AWS_REGION=garage AWS_ALLOW_HTTP=true
export AWS_ACCESS_KEY_ID=$(kubectl get secret -n jaritanet garage-secrets -o jsonpath='{.data.access-key-id}' | base64 -d)
export AWS_SECRET_ACCESS_KEY=$(kubectl get secret -n jaritanet garage-secrets -o jsonpath='{.data.secret-access-key}' | base64 -d)
docker run --rm -v "$PWD/images:/images:ro" -e AWS_ENDPOINT -e AWS_REGION -e AWS_ALLOW_HTTP \
  -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
  "$(kubectl get deployment -n jaritanet dither -o jsonpath='{.spec.template.spec.containers[0].image}')" \
  copy-store file:///images s3://dither
```

## The MCP gateway

With Postgres running, stop the gateway, load the dump and start it again:

```sh
kubectl scale -n jaritanet deployment/mcp-gateway --replicas=0
sed '/^SET transaction_timeout/d' restore/mcp_gateway.sql |
  kubectl exec -i -n jaritanet deployment/mcp-gateway-postgres -- psql -q -U mcpgw -d mcp_gateway -v ON_ERROR_STOP=1 --single-transaction
kubectl scale -n jaritanet deployment/mcp-gateway --replicas=2
```

The `sed` removes a setting that Postgres 16 does not know, written by the newer
pg_dump.

Hydra's database is not backed up. If Postgres lost its volume, sign-in stays down
everywhere until Hydra's tables and clients are made again. The Job that makes the
tables runs once, so run a copy of it, then restart Hydra, and then `auth`, which
registers the clients as it starts:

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
