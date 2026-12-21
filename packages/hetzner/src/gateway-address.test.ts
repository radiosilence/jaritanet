import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { configureGatewayAddress } from "./gateway-address.ts";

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
