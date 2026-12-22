import { expect, it } from "vitest";
import { podRoutes } from "./nodes.ts";

const node = (name: string, podCIDR?: string) => ({
  metadata: { name },
  spec: { podCIDR },
});
const sympathy = node("sympathy", "10.42.0.0/24");
const kratt = node("kratt", "10.42.3.0/24");
const lady = node("lady", "10.42.4.0/24");

it("routes each node's range through the peer of its name", () => {
  expect(podRoutes({ items: [lady, sympathy, kratt] })).toContainEqual({
    networkId: "k3s-lady",
    network: "10.42.4.0/24",
    peer: "lady",
    description: "Jaritanet lady",
  });
});

it.each([
  ["missing", [sympathy, kratt]],
  ["unknown", [sympathy, kratt, lady, node("tiny", "10.42.5.0/24")]],
  ["without a range", [sympathy, kratt, node("lady")]],
])("refuses a node that is %s", (_, items) => {
  expect(() => podRoutes({ items })).toThrow();
});
