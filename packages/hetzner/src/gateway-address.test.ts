import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { configureGatewayAddress } from "./gateway-address.ts";
import { gatewayRule } from "./tailnet-rule.ts";

it("moves the managed /32 without removing other addresses on the interface", () => {
  const commands = execFileSync(
    "sh",
    [
      "-ec",
      `
    ip() {
      case "$*" in
        'link show dev jnet0') return 0 ;;
        '-d link show type dummy') echo '6: jnet0: <UP>' ;;
        '-4 -o address show dev jnet0')
          echo '6: jnet0 inet 10.99.0.1/32 scope global'
          echo '6: jnet0 inet 10.99.0.2/32 scope global'
          echo '6: jnet0 inet 10.99.0.3/24 scope global'
          echo '6: jnet0 inet 10.90.0.4/32 scope global' ;;
        *) echo "$*" ;;
      esac
    }
    ${configureGatewayAddress("10.99.0.2")}
  `,
    ],
    { encoding: "utf8" },
  );
  expect(commands.trim().split("\n")).toEqual([
    "link set jnet0 up",
    "address replace 10.99.0.2/32 dev jnet0",
    "address del 10.99.0.1/32 dev jnet0",
  ]);
});

function reconcile(current: string, target?: string) {
  return execFileSync(
    "sh",
    [
      "-ec",
      `
    ip() {
      if [ "$*" = "rule list" ]; then
        echo "5207: from all to $CURRENT lookup 52"
        echo '5207: from all to 10.99.0.3 lookup 42'
        echo '5207: from all to 10.90.0.1 lookup 52'
        echo '5207: from all to 10.99.0.0/24 lookup 52'
      else
        echo "$*"
      fi
    }
    ${gatewayRule(target)}
  `,
    ],
    { encoding: "utf8", env: { CURRENT: current } },
  ).trim();
}

it("replaces a stale rule at the same priority and preserves unrelated rules", () => {
  expect(reconcile("10.99.0.1", "10.99.0.2")).toBe(
    "rule add pref 5207 to 10.99.0.2/32 lookup 52\nrule del pref 5207 to 10.99.0.1/32 lookup 52",
  );
  expect(reconcile("10.99.0.2/32", "10.99.0.2")).toBe("");
  expect(reconcile("10.99.0.2")).toBe(
    "rule del pref 5207 to 10.99.0.2/32 lookup 52",
  );
});
