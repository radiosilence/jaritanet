/**
 * Where the entry transports run: every node carrying `label`. A node can also
 * be reserved for them with `taint`, which keeps every other workload off it,
 * and the transports tolerate that taint so reserving a node never strands
 * them.
 */
export type EntryPlacement = { label: string; taint: string };

/** The scheduling fields of an entry transport's pod spec. */
export const entryScheduling = ({ label, taint }: EntryPlacement) => ({
  nodeSelector: { [label]: "true" },
  tolerations: [{ key: taint, operator: "Exists", effect: "NoSchedule" }],
});
