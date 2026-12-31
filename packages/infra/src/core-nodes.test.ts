import { expect, it } from "vitest";
import { askForNodes, nodesDown } from "./core-nodes.ts";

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

/** Answers with each in turn, then goes on giving the last. */
const cluster = (...answers: unknown[]) => {
  let asked = 0;
  return {
    asked: () => asked,
    list: () => answers[Math.min(asked++, answers.length - 1)],
  };
};
const ladyDown = { items: [node("lady", "Unknown"), node("kratt", "Unknown")] };
const satelliteDown = {
  items: [node("lady", "True"), node("kratt", "Unknown")],
};

it("goes on at once without a satellite", async () => {
  const { asked, list } = cluster(satelliteDown);
  expect(await askForNodes(list, ["kratt"], { attempts: 3, pause: 0 })).toEqual(
    { problem: undefined, satellites: ["kratt"] },
  );
  expect(asked()).toBe(1);
});

it.each([
  ["a core node", ladyDown],
  ["an answer it can read", {}],
])("waits for %s", async (_, first) => {
  const { asked, list } = cluster(first, satelliteDown);
  const { problem } = await askForNodes(list, ["kratt"], {
    attempts: 3,
    pause: 0,
  });
  expect(problem).toBeUndefined();
  expect(asked()).toBe(2);
});

it("gives up on a core node, naming it and not the satellite", async () => {
  const { asked, list } = cluster(ladyDown);
  const { problem } = await askForNodes(list, ["kratt"], {
    attempts: 3,
    pause: 0,
  });
  expect(problem).toBe("Core nodes not Ready: lady.");
  expect(asked()).toBe(3);
});

/** Reported and not thrown, or CORE_NODES_DOWN=warn could not let it through. */
it("reports an answer it cannot read", async () => {
  const { problem } = await askForNodes(() => ({}), [], {
    attempts: 1,
    pause: 0,
  });
  expect(problem).toContain("did not list its nodes");
});
