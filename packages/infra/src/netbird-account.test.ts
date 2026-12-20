import { expect, it, vi } from "vitest";
import { configureDns } from "./netbird-account.ts";

it("updates only the DNS suffix and leaves an already matching account alone", async () => {
  let settings = {
    dns_domain: "netbird.selfhosted",
    network_range: "10.91.0.0/16",
    pq_mlkem_mode: "permissive",
  };
  let writes = 0;
  let state = "";
  const fetchMock = vi.fn(async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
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
      return Response.json({ access_token: "test" });
    if (url.pathname === "/api/accounts")
      return Response.json([{ id: "account", settings }]);
    if (url.pathname === "/api/accounts/account" && init?.method === "PUT") {
      writes++;
      settings = JSON.parse(String(init.body)).settings;
      return Response.json({});
    }
    throw Error("Unexpected request");
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    await configureDns("https://bird.blit.cc", "test-password", "nb.blit.cc");
    expect(settings).toEqual({
      dns_domain: "nb.blit.cc",
      network_range: "10.91.0.0/16",
      pq_mlkem_mode: "permissive",
    });
    await configureDns("https://bird.blit.cc", "test-password", "nb.blit.cc");
    expect(writes).toBe(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
