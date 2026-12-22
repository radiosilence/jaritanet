import { expect, it } from "vitest";
import { groups, policies } from "./account.ts";

const reach = (group: string) =>
  Object.values(policies).filter(
    (p) => p.enabled !== false && (p.from === group || p.to === group),
  );

// NetBird access to every server depends on these.
it("leaves the operator a way into every server", () => {
  expect(groups["Jaritanet servers"]).toEqual(
    expect.arrayContaining(["sympathy", "kratt", "lady"]),
  );
  expect(policies["Jaritanet administration"]).toEqual({
    ruleName: "Mac tcp",
    from: "Jaritanet operators",
    to: "Jaritanet servers",
    protocol: "tcp",
    bidirectional: false,
  });
});

it("gives nothing access to everything, and the TV only files", () => {
  expect(reach("All")).toEqual([]);
  expect(reach("Jaritanet TV")).toMatchObject([
    { to: "Jaritanet files", ports: ["445"], bidirectional: false },
  ]);
});
