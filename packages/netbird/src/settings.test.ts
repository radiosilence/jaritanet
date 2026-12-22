import { expect, it } from "vitest";
import { Accounts, settings, settingsUpdate } from "./settings.ts";

it("changes what is declared and keeps every other live setting", () => {
  const live = {
    ...settings,
    peer_login_expiration: 86400,
    local_mfa_enabled: true,
    extra: { user_approval_required: true },
    unknown_to_us: ["a"],
  };
  const [account] = Accounts.parse([{ id: "a", settings: live }]);
  expect(settingsUpdate(account.settings)).toEqual({
    names: ["peer_login_expiration"],
    settings: { ...live, ...settings },
  });
});

it("writes nothing when the live settings match", () => {
  expect(
    settingsUpdate({ ...settings, local_mfa_enabled: true }),
  ).toBeUndefined();
});
