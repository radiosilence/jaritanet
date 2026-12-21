#!/bin/sh
# Run before NetBird starts. Keep the guard outside the forward chains
# NetBird edits. WireGuard checks the source prefix against the routing peer.
set -eu
if [ "${1:-}" != refresh ]; then
if [ -x /usr/local/sbin/jaritanet-recovery-ssh ]; then /usr/local/sbin/jaritanet-recovery-ssh; fi
nft -f - <<'NFT'
table inet jaritanet_mesh
delete table inet jaritanet_mesh
table inet jaritanet_mesh {
  set cluster {
    type ipv4_addr
    flags interval
    elements = { 10.42.0.0/16, 10.99.0.1, 10.91.5.143, 10.91.195.101, 10.91.10.115 }
  }
  chain ingress {
    type filter hook prerouting priority -310; policy accept;
    iifname != "wt0" return
    ip saddr @cluster ip daddr @cluster accept
    ip daddr { 10.42.0.0/16, 10.99.0.1 } counter drop
    fib daddr type != local counter drop
  }
}
NFT

# Cilium marks can equal NetBird's control mark. Only look up cluster
# destinations. The local table and directly connected pod routes still work.
for cidr in 10.42.0.0/16 10.99.0.1; do
  if ! ip -4 rule show | awk -v cidr="$cidr" '$1=="104:" && $5==cidr && $7==7120 {found=1} END {exit !found}'; then
    ip -4 rule add pref 104 to "$cidr" lookup 7120
  fi
done
fi

# Non-masqueraded routed sources are not peer addresses in NetBird's
# local INPUT ACL. Allow only the Kubernetes listeners on cluster IPs.
# NetBird can reconstruct this chain after a daemon restart.
chain=netbird-acl-input-rules
if nft list chain ip netbird "$chain" >/dev/null 2>&1 &&
   ! nft list chain ip netbird "$chain" | grep -q 'jaritanet-kubelet'; then
  nft -f - <<NFT
insert rule ip netbird $chain iifname "wt0" ip saddr 10.42.0.0/16 ip daddr 10.99.0.1 tcp dport 6443 counter accept comment "jaritanet-api"
insert rule ip netbird $chain iifname "wt0" ip saddr { 10.99.0.1, 10.42.0.0/16 } ip daddr { 10.99.0.1, 10.91.10.115, 10.91.195.101 } tcp dport 10250 counter accept comment "jaritanet-kubelet"
NFT
fi
