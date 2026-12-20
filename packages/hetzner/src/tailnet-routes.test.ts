import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { advertiseRoutes } from "./tailnet-routes.ts";

it.each([
  ["sympathy", "10.42.0.0/24,10.99.0.1/32"],
  ["kratt", "10.42.0.0/24"],
  ["lady", "10.42.0.0/24"],
])("advertises only the routes owned by %s", (node, routes) => {
  const gateway = { name: "sympathy", ip: "10.99.0.1" };
  const result = execFileSync(
    "sh",
    [
      "-ec",
      `
    tailscale() { printf '%s' "$*"; }
    cidr=10.42.0.0/24
    ${advertiseRoutes(gateway)}
  `,
    ],
    { encoding: "utf8", env: { NODE_NAME: node, GATEWAY_NAME: gateway.name } },
  );
  expect(result).toBe(
    `set --advertise-routes=${routes} --accept-routes=true --snat-subnet-routes=false`,
  );
});
