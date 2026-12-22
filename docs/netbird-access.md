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
routing, then Cilium health and full-size packets between pods on every pair of
nodes. The policy check creates a temporary namespace,
checks DNS and the source IP from kratt to sympathy, verifies a denied
port between two allowed requests, then deletes the namespace. The last checks the API and kubelets from hosts
and pods. If a node is Ready but traffic fails, compare its podCIDR with
`ip -4 route show table 7120` on each other host. Deleting a node may
reallocate its subnet. Update the corresponding [route](#pod-routes) before
resuming traffic.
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

## Pod routes

Cilium routes pods natively, so NetBird needs a Network Route for each node's
pod range: `k3s-<node>`, from that node's peer to the server group, with
masquerading off. The range is the node's `podCIDR`:

```sh
kubectl --context jaritanet get nodes -o custom-columns=NAME:.metadata.name,CIDR:.spec.podCIDR
```

The routes are declared in [`packages/netbird`](netbird-account.md#pod-routes),
which reads those ranges from the cluster on every run of `main`. A node that is
deleted and joins again can get another range, and its peer changes if it enrols
again. Its pods are then cut off from the other nodes while it still shows as
Ready, so apply the routes by hand and run the [checks](#checks):

```sh
mise run netbird:account up --refresh -s main
```

`k3s-api` is declared there too. Its range is always 10.99.0.1/32, but it also
points at a peer. If sympathy enrols again the same command moves it to the new
peer; until then the other nodes cannot reach the Kubernetes API.
