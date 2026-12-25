#!/bin/sh
# Installed on every node as jaritanet-mesh-routing. NetBird's unit runs it
# before the client starts, and a timer runs `jaritanet-mesh-routing refresh`
# for what can only be done once the client is up, and to put back the guard and
# the rules if something removed them.
set -eu

# Keep the guard outside the forward chains NetBird edits. WireGuard checks the
# source prefix against the routing peer.
install_guard() {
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
}

# Cilium marks can equal NetBird's control mark. Only look up cluster
# destinations. The local table and directly connected pod routes still work.
route_cluster() {
  for cidr in 10.42.0.0/16 10.99.0.1; do
    if ! ip -4 rule show | awk -v cidr="$cidr" '$1=="104:" && $5==cidr && $7==7120 {found=1} END {exit !found}'; then
      ip -4 rule add pref 104 to "$cidr" lookup 7120 || return 1
      echo "Added the rule that sends $cidr to NetBird's routes" >&2
    fi
  done
}

# networkd removes the rules it did not make each time it starts, as after an
# update of libc. NetBird's drop-in tells it not to, but networkd reads that as
# its own user, and passes over all of its settings if it cannot.
let_networkd_read() {
  dir=/etc/systemd/networkd.conf.d
  [ -f "$dir/99-netbird.conf" ] || return 0
  chmod 755 "$dir" &&
    chmod 644 "$dir/99-netbird.conf"
}

# NetBird drops what arrives on wt0 from a source its policies do not name, and
# routed pods and the gateway's 10.99.0.1 are not peer addresses. Accept them on
# the two Kubernetes ports, which authenticate the caller themselves. NetBird
# makes the chain anew each time it starts, a moment after wt0 appears. Without
# it the node's kubelet is unreachable, so its absence is a failure.
if [ "${1:-}" = refresh ]; then
  # A guard that cannot be installed fails the run, but only once the
  # exceptions below are in place: the kubelet must not depend on it.
  status=0
  let_networkd_read || status=1
  route_cluster || status=1
  if ! nft list table inet jaritanet_mesh >/dev/null 2>&1; then
    echo "The inet jaritanet_mesh table is missing: installing it" >&2
    install_guard || status=1
  fi
  ip link show wt0 >/dev/null 2>&1 || exit "$status"
  chain=NETBIRD-ACL-INPUT
  tries=20
  until iptables -w -S "$chain" >/dev/null 2>&1; do
    tries=$((tries - 1))
    if [ "$tries" = 0 ]; then
      echo "NetBird is up without $chain: routed traffic cannot reach the API server or kubelet here" >&2
      exit 1
    fi
    sleep 1
  done
  for source in 10.42.0.0/16 10.99.0.1; do
    set -- "$chain" -s "$source" -p tcp -m multiport --dports 6443,10250 -j ACCEPT
    iptables -w -C "$@" 2>/dev/null || iptables -w -I "$@"
  done
  exit "$status"
fi

if [ -x /usr/local/sbin/jaritanet-recovery-ssh ]; then /usr/local/sbin/jaritanet-recovery-ssh; fi

install_guard
let_networkd_read
route_cluster
