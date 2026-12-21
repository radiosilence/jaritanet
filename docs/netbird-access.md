# NetBird access

Management runs on sympathy at https://bird.blit.cc. Only the native host
clients carry cluster traffic. The gateway owns 10.99.0.1 on jnet0 before
k3s or either networking service starts.

| Host | NetBird address | Kubernetes address |
| --- | --- | --- |
| sympathy | 10.91.5.143 | 10.99.0.1 |
| kratt | 10.91.10.115 | 10.91.10.115 |
| lady | 10.91.195.101 | 10.91.195.101 |

## Access

The operator Mac has administrative access. Personal devices can reach one
another. Apple TV can reach only lady on TCP 445 for Infuse. Use
`smb://10.91.195.101` if tvOS cannot resolve the private name.
Server access includes ICMP, Cilium's VXLAN on UDP 8472 and health checks on
TCP 4240 in both directions, the gateway to agent kubelets on 10250, and
agents to the gateway on 6443 and 10250. Without UDP 8472 the nodes stay Ready
while pods on different nodes cannot reach each other or DNS. Only VPN entries
can reach the three TCP and UDP exit ports. Leave Default disabled.

One Network Route, `k3s-api`, advertises 10.99.0.1/32 from sympathy to the
server group, with masquerading off. Agents need it for the Kubernetes API and
to send VXLAN to sympathy, whose Kubernetes address is not its NetBird one.
Never distribute it to personal devices. It needs no access control group: the
address is local to sympathy, so the ordinary policies apply. Pod ranges need
no route.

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

The first checks the local public ingress path, and the second that node
addresses route over wt0 whatever Cilium's packet marks. `check-mesh` runs from
every node to every other: Cilium's health, full-size packets between hosts and
between pods, DNS, and the kubelets the policies admit. It places a temporary pod on each
node for the host pings. `check-policy` creates two temporary pods, checks DNS
and the source IP from kratt to sympathy, and verifies a denied port between two
allowed requests. Both delete their namespace. The last checks the API and
kubelets from hosts and pods.

If nodes are Ready but pods on different nodes cannot talk, check that NetBird
admits UDP 8472. Run this as root on each host. Cilium has rules of its own for
the port, so look only at NetBird's chain:

```sh
iptables -S NETBIRD-ACL-INPUT | grep 8472
```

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
