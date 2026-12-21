# NetBird access

Management runs on sympathy at https://bird.blit.cc. Only the native host
clients carry cluster traffic. The gateway owns 10.99.0.1 on jnet0 before
k3s or either networking service starts.

| Host | NetBird address | Kubernetes address | Pod range at cutover |
| --- | --- | --- | --- |
| sympathy | 10.91.5.143 | 10.99.0.1 | 10.42.0.0/24 |
| kratt | 10.91.10.115 | 10.91.10.115 | 10.42.3.0/24 |
| lady | 10.91.195.101 | 10.91.195.101 | 10.42.4.0/24 |

## Access

The operator Mac has administrative access. Personal devices can reach one
another. Apple TV can reach only lady on TCP 445 for Infuse. Use
`smb://10.91.195.101` if tvOS cannot resolve the private name.
Server access includes ICMP, Cilium TCP 4240, the gateway to agent kubelets
on 10250, and agents to the gateway on 6443 and 10250. Only VPN entries
can reach the three TCP and UDP exit ports. Leave Default disabled.

Server-only Network Routes advertise the pod ranges and gateway /32.
Never distribute these to personal devices. Masquerading is disabled for
Cilium identity. Check the route group and the host prerouting guard
together because site-to-site forwarding bypasses ordinary peer ACLs.
NetBird rebuilds its local INPUT chain on reconnect. The host timer restores
the narrow exceptions needed by routed Kubernetes sources.

## Checks

Run from the repository with the jaritanet context available.

```sh
mise run netbird:check-bootstrap
mise run netbird:probe
mise run netbird:check-mesh
mise run netbird:check-policy
mise run k3s:check-gateway
```

The first checks the local public ingress path. The next two check marked
routing and Cilium health. The policy check creates a temporary namespace,
checks DNS and the source IP from kratt to sympathy, verifies a denied
port between two allowed requests, then deletes the namespace. The last checks the API and kubelets from hosts
and pods. If a node is Ready but traffic fails, compare its podCIDR with
`ip -4 route show table 7120` on each other host. Deleting a node may
reallocate its subnet. Update the corresponding route before resuming traffic.
Check `sudo netbird status -d` for ICE endpoints, including when P2P is
reported. The two VPSes redirect UDP 50000–59999 to Hysteria, so NetBird
uses 41820. The host excludes virtual interfaces from candidate gathering.

## Emergency SSH

Sympathy and kratt have public SSH: `ssh root@46.224.208.89` and `ssh
root@185.194.53.190`. Lady is behind NAT and keeps Tailscale for ordinary
SSH only. From a Mac signed in to the tailnet use `ssh jc@100.74.66.121`.
Keep subnet advertisements empty and route acceptance off. Tailscale
cannot restore the cluster data plane. See
[recovery](architecture.md#netbird-recovery) before replacing a server.

## Automatic pod routes

Cilium uses Kubernetes IPAM and native routing. The host guard in
`packages/hetzner/scripts/netbird-routing.sh` filters forwarded traffic
independently of peer ACLs. The controller on sympathy watches Nodes and
publishes changes to the underlying mesh. Pulumi manages the controller
and its credentials only. Leave Tailscale subnet routing off.

The controller adopts `k3s-sympathy`, `k3s-lady` and `k3s-kratt` by network
ID, server peer and distribution group. It only updates existing pod
routes. Keep `k3s-api` (10.99.0.1/32) separately on sympathy with the
server group and masquerading off. Verify it manually during recovery.

1. Create a dedicated NetBird service user with the narrowest available
   role for listing peers and routes and updating routes. Verify its
   effective permissions before issuing an expiring token. The controller's
   ownership checks do not restrict what the token itself can do.
2. Run `mise run secret env.ROUTE_SYNC_TOKEN` and paste the token at the
   hidden prompt. This stores it in the pulumi item in 1Password. Pulumi
   marks it secret and mounts it only in the controller on sympathy.
   Repeat to rotate. The controller rereads the mounted token each cycle.
3. Run `mise run pulumi -- preview`, review the changes and deploy with
   `mise run pulumi -- up`. Without the token the deployment is omitted.
   With just the token it previews. Inspect
   `kubectl --context jaritanet -n jaritanet logs deployment/netbird-routes`
   and compare any proposed changes with
   `kubectl --context jaritanet get nodes -o custom-columns=NAME:.metadata.name,CIDR:.spec.podCIDR`.
4. Set `printf true | mise run secret env.ROUTE_SYNC_APPLY` and repeat
   preview and deployment to enable writes. Check for convergence in the
   logs and run the checks above. A failed sync backs off to one minute.
   Gateway startup never waits for the controller.

## Rollback and manual recovery

Pause writes with
`kubectl --context jaritanet -n jaritanet scale deployment/netbird-routes --replicas=0`
and wait for the pod to exit. Remove ROUTE_SYNC_APPLY from the 1Password
item and redeploy to return to preview. Removing both fields and redeploying
removes the controller. Neither operation reverts previous route changes.
Revoke unused tokens.

Missing or terminating Nodes freeze updates. Wait for replacement Nodes
and check their InternalIPs and peer addresses against `packages/infra/src/routes/pods.ts`
and the host guard. Re-enrolment with a different peer ID requires manual
ownership review. For a permanent removal, retire the route and update
the inventory and guard together. For a cyclic swap, schedule downtime,
record the old settings and remove only the affected pod routes in the
dashboard after confirming ownership. The controller never deletes routes.

Run `mise run netbird:rebuild-routes` with a NetBird token at the hidden
prompt or via `NB_PAT`. Check the dashboard for missing records and overlaps
before using `mise run netbird:rebuild-routes --apply`. This manual path
can create missing pod routes. After an interrupted apply, preview again
against fresh lists. Expect zero changes, run the checks above, then
resume the controller through Pulumi.
