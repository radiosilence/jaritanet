/**
 * The cluster's own versions: NetBird, k3s, and the Cilium that is its network.
 *
 * The updater moves NetBird's server within its current minor and, in the same
 * commit, the client that `install-netbird.sh` puts on the hosts. A minor moves
 * by hand, both together.
 *
 * The k3s and Cilium minors must pair, which `K3sConfSchema` checks against
 * `CILIUM_K8S_SUPPORT` when `stack.ts` parses them. The version updater moves
 * each to the newest patch of its current minor (`.github/tracked-versions.yml`,
 * by `tagPrefix`); a minor moves by hand, here and in that `tagPrefix`
 * together, with the compatibility row in place. Patches are not optional:
 * Cilium 1.20.0 crash-looped on kernel 7.2+, whose verifier rejects a feature
 * probe that 1.20.2 fixed (cilium/cilium#48016).
 *
 * An app on its main track has the commit it runs here too. Its package would
 * otherwise deploy the release it was published with.
 */
export const VERSIONS = {
  netbird: "docker.io/netbirdio/netbird-server:0.85.2",
  netbirdDashboard: "docker.io/netbirdio/dashboard:v2.103.1-rootless",
  backup: "ghcr.io/radiosilence/jaritanet-backup:1.2.0",
  k3s: "v1.36.8+k3s1",
  cilium: "1.20.6",
  koan: "9c62bcf92e9d906ba85029b577971e7c227e9080",
  seanced: "c8caadedcfb27503556dc819095580c170c8d733",
} as const;
