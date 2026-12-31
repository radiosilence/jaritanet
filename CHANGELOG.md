# Changelog

## Unreleased

- Deploys and `mise run netbird:state` connect only to a server that proves the host
  key listed in `packages/infra/known_hosts`. They had accepted whatever answered at
  the address, which could have collected the secrets a deploy sends.
- Read the cluster's kubeconfig without printing it. A remote command's output goes to
  the deploy's log unless its logging is off. This does not read it again: it holds from
  the next time something does. A read whose connection breaks after the output still
  prints it, in its error.
- Describe what to do after k3s is uninstalled or its server is rebuilt from Hetzner's
  console. None of the commands that set k3s up run again by themselves.
- Back up only what cannot be derived or fetched again: about 3 MB a night instead of
  84 MB, so 105 MB in the bucket instead of the 2.9 GB it was heading for. koan's copy
  leaves out what a scan makes and NetBird's its geolocation databases. koan has to scan
  after a restore, and everyone signs in to it again.
- Refuse SSH passwords on sympathy, as on kratt. Nothing in the stack said so, and
  Hetzner's console can give root a password at any time. The command failed on Ubuntu
  26.04, whose OpenSSH prints `PermitRootLogin` by another name. When it fails it now
  puts back the file it replaced, and it no longer hides a failed reload.
- Describe closing the Kubernetes API in an emergency, and the ways into sympathy
  through Hetzner. The commands leave the public rule alone unless the one that admits
  kratt and lady is in place, and do not depend on a service that sympathy runs.
- Expire Pulumi's copies of past states after 14 days, and write one copy per deploy
  instead of two. They had reached 950 MB of the 10 GB that R2 gives away. Run
  `mise run pulumi:bootstrap` once to set the expiry on the existing bucket.
- Let kōan keep 1 GB of artists' pictures in R2 instead of 5 GB, for the same reason.
- Make a private R2 bucket, `agent-backups`, and a key that reaches only it, for restic
  to back up agent data from a Mac. The stack's `agentBackup*` outputs hold what it
  signs in with.
- Identify the Kubernetes provider by the server it runs on. New certificate authorities
  for the cluster would have replaced the provider and with it everything in the
  cluster, volumes included. They now update it in place.
- Give an agent's installer its join token and node password on standard input, and
  read the join token without printing it. A remote command's output goes to the
  deploy's log, and one that fails quotes its whole script there.
- Agree a post-quantum key between every two NetBird clients that support it, so
  mesh traffic recorded today cannot be decrypted by a later quantum computer. Only
  clients with a setting of their own did, which the servers' script turns on.
- Accept a koan backup that has `auth/server.key`, which the next koan keeps its
  secrets in, and refuse one whose key is missing, damaged or not the one its database
  was sealed under. The check wanted the Ed25519 key, which a new server does not have.
- Copy a service again before reporting that its backup failed the check, since koan can
  be given new keys between its database being copied and its keys.
- Tell the two hard drives apart on the Storage dashboard. Its panels used a label
  that node-exporter does not have, so both drives had the same name and their errors
  were added together.
- Deploy while a satellite node is down, and stop at once, naming the node, while a
  core one is. The metrics DaemonSets wanted a pod on kratt while it was off, so every
  deploy waited ten minutes for it and failed. A node is core unless `stack.ts` marks
  it as a satellite. Each VPN entry's resolver has a DaemonSet of its own, so an
  entry that is off does not hold back the others' update.
- Add a Grafana dashboard that shows which app is making a node's disks busy, opening
  on lady's hard drives. The others showed only that a disk was busy.
- Describe restoring the MCP gateway once it and Hydra each have a Postgres user. The
  dump is loaded as the gateway's user, since loading one as the superuser runs
  whatever was planted in it as the superuser. An empty server has neither user, so
  the package's owners Job is run first.
- Send a Telegram message when a pod's memory runs away, a node is not Ready or is
  short of memory, or containers keep failing, and from outside the cluster when
  sympathy stops answering. A leak in koan had taken lady down two hours after the
  metrics first showed it, and nobody was told.
- Let cameras that upload to Frame.io send their photos to dïther instead: port 53
  opens for dïther's name server, and Traefik passes `api.frame.io` through to it.
- Take a dïther release as soon as it is out. The updater followed GitHub's latest
  release, which dïther marks only once Apple has notarised its Mac app.
- Keep the rules that send pod traffic over the mesh when systemd-networkd
  restarts, and put them back within 30 seconds if they go. An update of libc had
  cut every site on lady off. lady's copy of the script now comes with the deploy.
- Let dïther's worker reach R2 by Cloudflare's addresses rather than by name,
  which had cut it off from DNS and so from its queue.
- Keep the artists' pictures koan serves in their R2 bucket, up to 5 GB of them.
- Keep dïther's images in an R2 bucket the stack makes, copied from Garage by a
  Job, so they no longer depend on the machine at home.
- Make a private R2 bucket, and a key for it alone, for the artists' pictures
  koan serves, so they take no room on its data volume.
- Use the gateway's host address for k3s so local ingress can start before
  mesh enrolment. Verify the advertised node IP when restarting the server.
- Start gateway ingress before provisioning remote entries. Stage a host-owned
  address so its route can be verified before changing the k3s node IP.
- Select exits by hostname so a missing node can join later. Check local HTTPS
  before provisioning remote entries or enrolling an independent gateway.
- Remove obsolete gateway addresses and routing rules when the staged IP changes.
