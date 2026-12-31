import { expect, it } from "vitest";
import { nodesDown } from "./core-nodes.ts";

const node = (name: string, ready: string) => ({
  metadata: { name },
  status: {
    conditions: [
      { type: "MemoryPressure", status: "False" },
      { type: "Ready", status: ready },
    ],
  },
});
const down = (...items: unknown[]) => nodesDown({ items }, ["kratt"]);

it("finds nothing wrong with a healthy cluster", () => {
  expect(
    down(node("sympathy", "True"), node("lady", "True"), node("kratt", "True")),
  ).toEqual({ core: [], satellites: [] });
});

/** `Unknown` is a machine that is off, `False` a kubelet that says so. */
it.each(["Unknown", "False"])("tells the two kinds apart at %s", (ready) => {
  expect(down(node("lady", "True"), node("kratt", ready))).toEqual({
    core: [],
    satellites: ["kratt"],
  });
  expect(down(node("lady", ready), node("kratt", "True"))).toEqual({
    core: ["lady"],
    satellites: [],
  });
});

it("takes a node nobody has classified for a core one", () => {
  expect(down(node("new", "Unknown")).core).toEqual(["new"]);
});

it("takes a node that reports no Ready condition for one that is down", () => {
  expect(
    down({ metadata: { name: "lady" }, status: { conditions: [] } }).core,
  ).toEqual(["lady"]);
});

it("refuses an answer that is not a list of nodes", () => {
  expect(() => nodesDown({}, [])).toThrow();
});
