#!/bin/sh
# Limits lady's Tailscale interface to sshd. Copied there by hand, as
# /usr/local/sbin/jaritanet-recovery-ssh: Pulumi cannot reach the host, and the
# seed installs only the hooks that run this at boot.
set -eu
nft -f - <<'NFT'
table inet jaritanet_recovery
delete table inet jaritanet_recovery
table inet jaritanet_recovery {
  chain input {
    type filter hook input priority -50; policy accept;
    iifname "tailscale0" tcp dport 22 accept
    iifname "tailscale0" counter drop
  }
  chain forward {
    type filter hook forward priority -50; policy accept;
    iifname "tailscale0" counter drop
    oifname "tailscale0" counter drop
  }
}
NFT
