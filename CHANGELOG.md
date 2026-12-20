# Changelog

## Unreleased

- Deploy NetBird alongside Tailscale on sympathy. Initialise the owner locally
  before publishing the dashboard and management API.

- Start gateway ingress before provisioning remote entries. Stage a host-owned
  address so its route can be verified before changing the k3s node IP.
- Select exits by hostname so a missing node can join later. Check local HTTPS
  before provisioning remote entries or enrolling an independent gateway.
- Remove obsolete gateway addresses and routing rules when the staged IP changes.
