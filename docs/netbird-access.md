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
mise run k3s:check-gateway
```

The first checks the local public ingress path. The next two check marked
routing and Cilium health. The last checks the API and kubelets from hosts
and pods. If a node is Ready but traffic fails, compare its podCIDR with
`ip -4 route show table 7120` on each other host. Deleting a node may
reallocate its subnet. Update the corresponding route before resuming traffic.
Check `sudo netbird status -d` for ICE endpoints, including when P2P is
reported. The two VPSes redirect UDP 50000–59999 to Hysteria, so NetBird
uses 41820. The host excludes virtual interfaces from candidate gathering.

## Emergency SSH

Sympathy has public SSH. Lady and kratt keep their existing Tailscale
registrations for ordinary SSH only. From a Tailscale-connected Mac use
`ssh jc@100.74.66.121` or `ssh root@100.124.216.79`. Keep subnet
advertisements empty and route acceptance off. Tailscale cannot restore
the cluster data plane. See [recovery](architecture.md#netbird-recovery)
before replacing a server.

## Rebuild cluster routes

Until [the controller lands](https://github.com/radiosilence/jaritanet/issues/2055),
run `mise run netbird:rebuild-routes` after node replacement. Supply a
NetBird personal access token at the hidden prompt or via `NB_PAT`. Create one
in [the dashboard](https://bird.blit.cc) under User settings → Personal access
tokens. Choose a short expiry and save it in 1Password if needed again. The token
needs peer and route read access and route write access for apply. Keep it
out of shell history. Use the jaritanet kubeconfig context.

Review the preview, then run `mise run netbird:rebuild-routes --apply`.
The task creates missing routes and updates matching records in place.
It never deletes routes. Resolve changed peer ownership or overlapping
subnets manually. Rerun after an interrupted apply and expect zero changes,
then run the mesh and gateway checks above.
