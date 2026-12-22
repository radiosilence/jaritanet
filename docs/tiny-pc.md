# Add a tiny PC from the home LAN

1. Write Ubuntu's cloud image to the PC's internal disk from another machine,
   which destroys what is on it. Use Ethernet with DHCP. `mise-tasks/seed`
   explains why there is no installer.
2. Choose a unique hostname and add it to `packages/netbird/src/account.ts`
   [before it enrols](netbird.md#adding-or-replacing-a-server). Set
   `SEED_NODE_LABELS` if a workload selects it by label. Do not give it lady's
   `file-node` label.
3. Find the USB stick with `diskutil list` and run `mise run seed /dev/diskN tiny`,
   which formats it. The SSH key has to be in the agent. The stick then holds the
   k3s agent token: keep it local, and never post it. To ship a machine, provision
   and enrol it at home first and remove the stick. Boot the PC with the stick,
   wait for cloud-init, then remove it.
4. Create a single-use, short-lived NetBird setup key for the server group. Verify
   the LAN host key, then pipe the NetBird key to the staged helper, for example
   `pbpaste | ssh jc@192.168.50.123 sudo -n /usr/local/sbin/jaritanet-netbird tiny`,
   and clear the clipboard. Never put it in shell history, the seed or Git. The
   k3s agent retries until `wt0` has its address.
5. Admit the node to the mesh: steps 3 and 4 of
   [adding a server](netbird.md#adding-or-replacing-a-server), which add its
   address to the hosts' guard and publish its pod route.

When replacing a machine, keep the old peer and disks until the new one is
verified. The router needs no inbound port.
