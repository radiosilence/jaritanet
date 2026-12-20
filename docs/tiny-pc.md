# Add a tiny PC from the home LAN

Use this for a machine you control physically. The current seed provisions
a **k3s agent on Tailscale** and stages the native NetBird client for a
separate enrolment. GitHub Actions never needs to reach the PC.

## Before boot

1. Choose a unique lower-case name. Add it to the `hosts` inventory in
   [netbird-hosts.ts](../packages/infra/src/netbird-hosts.ts) via PR before
   enrolment. Never reuse a live peer name. For a replacement, retire the
   old peer only after confirming the old PC is offline.
2. Write an Ubuntu cloud image matching the CPU to the internal disk.
   Verify the target carefully, as imaging overwrites the disk. Use wired
   Ethernet with DHCP. The separate FAT32 CIDATA stick supplies cloud-init
   settings on first boot and cannot bootstrap an empty disk by itself.
3. On the Mac, unlock 1Password. Check `ssh-add -L` as the first SSH public
   key is installed. Check `kubectl --context jaritanet get nodes -o wide`
   and `mise run netbird:probe` before adding the new node.
4. Provide a one-use, tagged, non-ephemeral Tailscale auth key as
   `SEED_TS_AUTHKEY` via the local secret environment. Use the cluster tag.
   Leave `SEED_NODE_LABELS` unset for a new general worker. For a replacement
   the task reads existing Jaritanet labels. Check the printed list, especially
   before reusing a node that hosts storage.

## Prepare and join

```sh
diskutil list external
# Replace diskN with the whole external seed drive. This erases it.
SEED_NETBIRD=1 mise run seed /dev/diskN tiny
diskutil eject /dev/diskN
```

Keep the drive at home. It contains the Tailscale key and k3s server token
in plaintext. Do not copy user-data into an issue, log or public image.
Boot the PC from its internal disk with the stick attached. After cloud-init
finishes, remove and securely erase the stick. Check `cloud-init status --wait`
locally. If the hostname is new, verify the SSH host key at the console
before trusting it on the Mac.

Use the [NetBird API credential](netbird-access.md#audit-and-recreate)
and replace the example IP with the DHCP lease. No port forward is required.

```sh
ssh jc@192.168.50.123 'hostname -s; sudo -n true; netbird version'
mise run netbird:hosts check
mise run netbird:hosts enrol tiny jc@192.168.50.123
mise run netbird:hosts check
kubectl --context jaritanet get nodes -o wide
mise run netbird:probe
mise run k3s:check-gateway
```

The enrolment command sends a ten-minute one-use key over SSH and revokes
it after the attempt. If interrupted, inspect the peer and setup key lists
before retrying. If staging failed, pipe
`packages/infra/scripts/install-netbird.sh` into
`ssh jc@192.168.50.123 sudo -n sh -s` over the verified SSH path.
Do not rerun cloud-init to fix a missing binary.

Check the new machine's `netbird status -d` and ping another server's
NetBird IP using `ping -I wt0`. Reboot before putting the PC away. Verify
it reconnects and k3s returns Ready on its original Tailscale address.
For rollback see [parallel enrolment](architecture.md#parallel-netbird-enrolment).
