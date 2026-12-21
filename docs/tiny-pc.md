# Add a tiny PC from the home LAN

1. Verify the disk and write the appropriate Ubuntu cloud image to the PC.
   Imaging destroys existing data. Use Ethernet with DHCP. The CIDATA stick
   provides first-boot configuration to this image.
2. Choose a unique hostname. Check `ssh-add -L` on the Mac and the current
   cluster with `kubectl --context jaritanet get nodes -o wide`. Set
   `SEED_NODE_LABELS` for a new workload host if needed. Do not give a new
   machine lady's storage labels.
3. Use `diskutil list` to identify the external USB drive. Run
   `mise run seed /dev/diskN tiny`. This formats the selected drive.
   The stick contains a k3s token. Keep it local and secure. Boot the PC
   with the stick, wait for cloud-init, then remove it.
4. Issue a single-use, short-lived NetBird setup key for the intended server
   group. On the Mac pipe the key directly to the staged helper after
   verifying the LAN host key. For example, with the key on the clipboard,
   run `pbpaste | ssh jc@192.168.50.123 sudo -n /usr/local/sbin/jaritanet-netbird tiny`
   and clear the clipboard. Never put it in shell history, the seed or Git.
5. Check the peer and group memberships. The server group's policies admit
   the new node to VXLAN and the API, and it needs no route for its pods. The
   k3s agent retries until wt0 has one 10.91.x.x/16 address. Add that address
   to the host address sets in `packages/hetzner/scripts/netbird-routing.sh`
   and allow kubelet access.
   Run the [network checks](netbird-access.md#checks).

Protect the old peer and disks until replacement is verified. No inbound
router port or CI connection to the home LAN is needed.
