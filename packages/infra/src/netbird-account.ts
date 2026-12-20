import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

/** Authenticate with the embedded owner to bootstrap the provider token. */
export async function ownerToken(base: string, password: string) {
  const origin = new URL(base).origin;
  if (!origin.startsWith("https://"))
    throw new Error("Invalid NetBird URL or DNS domain");
  const random = () => randomBytes(40).toString("base64url");
  const state = random(),
    verifier = random();
  const client = "netbird-dashboard",
    redirect = origin + "/nb-auth";
  let url = new URL(
    origin +
      "/oauth2/auth?" +
      new URLSearchParams({
        response_type: "code",
        client_id: client,
        redirect_uri: redirect,
        scope: "openid profile email groups",
        state,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
      }),
  );
  const cookies = new Map<string, string>();
  let form: URLSearchParams | undefined,
    submitted = false;
  let token: string | undefined;
  const request = (target: URL | string, init?: RequestInit) =>
    fetch(target, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
  for (let i = 0; i < 12; i++) {
    if (url.origin !== origin) throw new Error("Unexpected NetBird redirect");
    if (url.pathname === "/nb-auth") {
      if (
        url.searchParams.get("state") !== state ||
        !url.searchParams.get("code")
      )
        throw new Error("Invalid NetBird callback");
      const response = await request(origin + "/oauth2/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: url.searchParams.get("code")!,
          client_id: client,
          redirect_uri: redirect,
          code_verifier: verifier,
        }),
      });
      if (!response.ok) throw new Error("NetBird token exchange failed");
      token = z
        .object({ access_token: z.string().min(1) })
        .parse(await response.json()).access_token;
      break;
    }
    if (!url.pathname.startsWith("/oauth2/"))
      throw new Error("Unexpected NetBird login path");
    const response = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(20000),
      headers: { cookie: [...cookies.values()].join("; ") },
      method: form ? "POST" : "GET",
      body: form,
    });
    for (const cookie of response.headers.getSetCookie())
      cookies.set(cookie.split("=")[0], cookie.split(";")[0]);
    form = undefined;
    const location = response.headers.get("location");
    if (location) {
      url = new URL(location, url);
      continue;
    }
    const html = await response.text();
    if (
      !response.ok ||
      submitted ||
      !html.includes('name="password"') ||
      !html.includes('name="login"')
    )
      throw new Error("Unexpected NetBird login form");
    const action = html.match(/<form[^>]*action="([^"]+)"/)?.[1];
    if (action) url = new URL(action.replaceAll("&amp;", "&"), url);
    form = new URLSearchParams({ login: "jc@blit.cc", password });
    submitted = true;
  }
  if (!token) throw new Error("NetBird login failed");
  return token;
}

export async function providerToken(
  base: string,
  password: string,
  previous?: string,
) {
  const origin = new URL(base).origin;
  if (!origin.startsWith("https://")) throw new Error("Invalid NetBird URL");
  // Reuse the token while it is valid, including across normal deployments.
  if (previous?.startsWith("nbp_")) {
    const response = await fetch(origin + "/api/users", {
      headers: { Authorization: "Token " + previous },
      signal: AbortSignal.timeout(20000),
    });
    if (response.ok) return previous;
    if (response.status !== 401 && response.status !== 403) {
      throw new Error("NetBird token validation failed");
    }
  }
  const access = await ownerToken(base, password);
  const headers = {
    Authorization: "Bearer " + access,
    "Content-Type": "application/json",
  };
  const users = await fetch(origin + "/api/users", {
    headers,
    signal: AbortSignal.timeout(20000),
  });
  if (!users.ok) throw new Error("NetBird user lookup failed");
  const current = z
    .array(z.object({ id: z.string(), is_current: z.boolean() }))
    .parse(await users.json())
    .filter((u) => u.is_current);
  if (current.length !== 1) throw new Error("NetBird owner not found");
  const response = await fetch(
    origin + "/api/users/" + encodeURIComponent(current[0].id) + "/tokens",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "jaritanet-pulumi", expires_in: 90 }),
      signal: AbortSignal.timeout(20000),
    },
  );
  if (!response.ok) throw new Error("NetBird token creation failed");
  return z
    .object({ plain_token: z.string().min(1) })
    .parse(await response.json()).plain_token;
}

if (import.meta.main) {
  const { setTimeout: delay } = await import("node:timers/promises");
  let done = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const token = await providerToken(
        process.env.NETBIRD_URL!,
        process.env.NETBIRD_PASSWORD!,
        process.env.PULUMI_COMMAND_STDOUT?.trim(),
      );
      process.stdout.write(token);
      done = true;
      break;
    } catch {
      await delay(5000);
    }
  }
  if (!done) {
    process.stderr.write("NetBird provider token bootstrap failed.\n");
    process.exitCode = 1;
  }
}
