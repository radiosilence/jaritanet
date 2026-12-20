# Changelog

## Unreleased

- Start gateway ingress before provisioning remote entries. Stage a host-owned
  address so its route can be verified before changing the k3s node IP.
