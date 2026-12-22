/**
 * The `affinity` that pins a pod to one node by name. For any pod that holds a
 * secret or state: an agent can change its own node's labels, the hostname one
 * included, but not its name, and a pod brings its credentials with it.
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
