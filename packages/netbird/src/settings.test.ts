import { expect, it } from "vitest";
import { Accounts } from "./settings.ts";

const declared = {
  peer_login_expiration_enabled: true,
  peer_login_expiration: 2_592_000,
  pq_mlkem_mode: "permissive",
};
const others = {
  local_mfa_enabled: true,
  extra: { user_approval_required: true },
  unknown_to_us: ["a"],
};
const account = (settings: object) => [{ id: "a", domain: "b", settings }];

it.each([
  ["different", { peer_login_expiration: 86_400, pq_mlkem_mode: "off" }],
  ["stricter", { ...declared, pq_mlkem_mode: "strict" }],
  ["missing", {}],
  ["right", declared],
])("sets what is declared when it is %s, and keeps the rest", (_, live) => {
  expect(Accounts.parse(account({ ...live, ...others }))).toEqual(
    account({ ...declared, ...others }),
  );
});
