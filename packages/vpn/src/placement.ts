/**
 * Where the entry transports run: every node carrying `label`. A node can also
 * be reserved for them with `taint`, which keeps every other workload off it,
 * and the transports tolerate that taint so reserving a node never strands
 * them.
 */
export type EntryPlacement = { label: string; taint: string };

/**
 * An entry node, and whether its server keys are its own. Without `ownKeys` it
 * serves the keys that were once common to every entry. The two exist side by
 * side so that entries can move to their own one at a time: a device whose
 * profile predates one entry's move still connects through the others.
 */
export type EntryKeys = { node: string; ownKeys: boolean };

/** The scheduling fields of an entry transport's pod spec. */
export const entryScheduling = ({ label, taint }: EntryPlacement) => ({
  nodeSelector: { [label]: "true" },
  tolerations: [{ key: taint, operator: "Exists", effect: "NoSchedule" }],
});
