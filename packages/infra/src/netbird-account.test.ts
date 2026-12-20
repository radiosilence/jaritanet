import { expect, it, vi } from "vitest";
import { providerToken } from "./netbird-account.ts";

it("reuses a working provider token", async () => {
  const fetchMock = vi.fn(async () => Response.json([]));
  vi.stubGlobal("fetch", fetchMock);
  try {
    expect(
      await providerToken("https://bird.blit.cc", "password", "nbp_existing"),
    ).toBe("nbp_existing");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("bootstraps a replacement token with the owner login", async () => {
  let state = "";
  const fetchMock = vi.fn(async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (
      url.pathname === "/api/users" &&
      (init?.headers as Record<string, string>)?.Authorization ===
        "Token nbp_old"
    )
      return new Response(null, { status: 401 });
    if (url.pathname === "/oauth2/auth" && init?.method !== "POST") {
      state = url.searchParams.get("state")!;
      return new Response(
        '<form><input name="login"><input name="password"></form>',
      );
    }
    if (
      url.pathname !== "/oauth2/token" &&
      url.pathname.startsWith("/oauth2/") &&
      init?.method === "POST"
    )
      return new Response(null, {
        status: 302,
        headers: {
          location: "https://bird.blit.cc/nb-auth?code=example&state=" + state,
        },
      });
    if (url.pathname === "/oauth2/token")
      return Response.json({ access_token: "session" });
    if (url.pathname === "/api/users")
      return Response.json([{ id: "owner", is_current: true }]);
    if (url.pathname === "/api/users/owner/tokens" && init?.method === "POST") {
      expect(JSON.parse(String(init.body))).toEqual({
        name: "jaritanet-pulumi",
        expires_in: 90,
      });
      return Response.json({ plain_token: "nbp_new" });
    }
    throw Error("Unexpected request");
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    expect(
      await providerToken("https://bird.blit.cc", "password", "nbp_old"),
    ).toBe("nbp_new");
  } finally {
    vi.unstubAllGlobals();
  }
});
