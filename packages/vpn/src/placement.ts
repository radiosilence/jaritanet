/**
 * Where the entry transports run: every node carrying `label`. A node can also
 * be reserved for them with `taint`, which keeps every other workload off it,
 * and the transports tolerate that taint so reserving a node never strands
 * them.
 */
export type EntryPlacement = { label: string; taint: string };

/**
 * An entry node, and what the resource names of its server keys start with.
 * Every entry has keys of its own. The gateway's prefix is empty: its keys were
 * the first, and renaming a resource would replace its value.
 */
export type EntryKeys = { node: string; keyPrefix: string };

/**
 * Pins a pod to one node by name, which an agent cannot change, where it can
 * relabel itself: a pod brings its credentials with it.
 */
export const nodeByName = (node: string) => ({
  nodeAffinity: {
    requiredDuringSchedulingIgnoredDuringExecution: {
      nodeSelectorTerms: [
        {
          matchFields: [
            { key: "metadata.name", operator: "In", values: [node] },
          ],
        },
      ],
    },
  },
});

/**
 * The scheduling fields of an entry transport's pod spec: the one node it is
 * for, once that node carries the label.
 */
export const entryNodeScheduling = (entry: EntryPlacement, node: string) => ({
  ...entryScheduling(entry),
  affinity: nodeByName(node),
});

/** The scheduling fields of a pod that runs on every entry node. */
export const entryScheduling = ({ label, taint }: EntryPlacement) => ({
  nodeSelector: { [label]: "true" },
  tolerations: [{ key: taint, operator: "Exists", effect: "NoSchedule" }],
});
