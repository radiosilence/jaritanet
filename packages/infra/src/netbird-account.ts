import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

/** Authenticate with the embedded owner and preserve all other account settings. */
export async function configureDns(
  base: string,
  password: string,
  domain: string,
) {
  const origin = new URL(base).origin;
  if (
    !origin.startsWith("https://") ||
    !/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/.test(domain)
  )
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
  const api = async (path: string, body?: unknown, method = "GET") => {
    const response = await request(origin + "/api/" + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok)
      throw new Error("NetBird account API returned " + response.status);
    return response.json();
  };
  const schema = z
    .array(
      z.object({ id: z.string(), settings: z.record(z.string(), z.unknown()) }),
    )
    .length(1);
  const [account] = schema.parse(await api("accounts"));
  if (account.settings.dns_domain === domain) return;
  await api(
    "accounts/" + encodeURIComponent(account.id),
    { settings: { ...account.settings, dns_domain: domain } },
    "PUT",
  );
  const [updated] = schema.parse(await api("accounts"));
  if (updated.settings.dns_domain !== domain)
    throw new Error("NetBird DNS verification failed");
}

if (import.meta.main) {
  // The ingress may exist before DNS and TLS are ready on a fresh gateway.
  const { setTimeout: delay } = await import("node:timers/promises");
  let done = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await configureDns(
        process.env.NETBIRD_URL!,
        process.env.NETBIRD_PASSWORD!,
        process.env.NETBIRD_DNS_DOMAIN!,
      );
      done = true;
      break;
    } catch {
      await delay(5000);
    }
  }
  if (!done) {
    process.stderr.write(
      "NetBird DNS configuration failed; check ingress and owner credentials.\n",
    );
    process.exitCode = 1;
  }
}
