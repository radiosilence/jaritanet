import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { buildProfile, PROBE_URL } from "./singbox.ts";

/**
 * Runs the real sing-box binary over every profile shape we deliver.
 *
 * sing-box's published schema always describes the latest release, so it
 * cannot answer the question that costs us: will the core our devices run
 * accept this? July's outage was `store_dns`,
 * valid in current sing-box and rejected by the 1.13 cores every device was on,
 * and every device fetches the same file, so the whole fleet went down at once.
 *
 * `check` runs the version's own parser and initialises the outbounds, so it
 * rejects a malformed REALITY key or an unknown field alike. The cost is that
 * fixtures must be plausible rather than merely well-shaped: a REALITY key has
 * to be 32 bytes of base64url, a UUID has to parse and the pinned hy2
 * certificate has to be a PEM certificate.
 *
 * Outside CI it is skipped when docker cannot run the image: no daemon, or no
 * copy of the image and no network to pull one. In CI it always runs.
 */

/**
 * The oldest core a delivered profile must work on. Raising it is a deliberate
 * act: every device has to be on the new version first, or the next profile
 * change is free to use a field that bricks the ones that aren't. SagerNet does
 * not publish a container image for every release, so pick one that has one.
 */
const MIN_CORE = "v1.14.0-alpha.47";
const IMAGE = `ghcr.io/sagernet/sing-box:${MIN_CORE}`;

const node = {
  name: "primary",
  server: "1.2.3.4",
  hysteria: {
    altPorts: [3478, 4500],
    certificate: `-----BEGIN CERTIFICATE-----
MIIBQTCB6KADAgECAgkA/0yZM3FAWr4wCgYIKoZIzj0EAwIwFzEVMBMGA1UEAwwM
d3d3LmJpbmcuY29tMCAXDTI2MTAyMTExNDMwOFoYDzIxMjYwOTI3MTE0MzA4WjAX
MRUwEwYDVQQDDAx3d3cuYmluZy5jb20wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC
AAT+EIeW4b1uncVX98gFcfgrKnnu4CGAOGw5R3dWEshggK1fS18epQOqTtvoGubc
ZTqenf+jPBJI0jkCOqYPAI4woxswGTAXBgNVHREEEDAOggx3d3cuYmluZy5jb20w
CgYIKoZIzj0EAwIDSAAwRQIhAMcWK5G+jfX0oRLFHoMy2SHjMPDYgOo/8O37eeNV
hQ2uAiARvbMllWO/lUT1EV3lKn/SLI2+hROeHL6EGKFHgosE0w==
-----END CERTIFICATE-----`,
    hop: { from: 50000, to: 59999 },
    obfsPassword: "obfs-password",
    passwords: { guest1: "guest-pw", jc: "admin-pw" },
    port: 443,
    sni: "www.bing.com",
  },
  reality: {
    altPorts: [2083],
    publicKey: "VQw0Oi7DtJ4Ck_-cPdrjma1wlbCzpkQe_AE3UzjmY5Y",
    serverNames: ["www.google.co.uk", "www.bing.com", "www.apple.com"],
    shortId: "0123456789abcdef",
    uuids: {
      guest1: "22222222-2222-2222-2222-222222222222",
      jc: "11111111-1111-1111-1111-111111111111",
    },
  },
};
const edge = {
  ...node,
  name: "helsinki",
  server: "5.6.7.8",
  hysteria: {
    ...node.hysteria,
    obfsPassword: "edge-obfs",
    passwords: { jc: "edge-pw" },
  },
  reality: {
    ...node.reality,
    publicKey: "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo",
    shortId: "fedcba9876543210",
    uuids: {
      guest1: "44444444-4444-4444-4444-444444444444",
      jc: "33333333-3333-3333-3333-333333333333",
    },
  },
};
const xhttpNode = {
  ...node,
  reality: { ...node.reality, xhttpPort: 2053 },
  xhttp: { host: "cdn.example.com", path: "/secret" },
};
const exits = [
  {
    name: "home",
    port: 9000,
    method: "aes-128-gcm",
    password: "ss-psk",
    server: "10.91.0.1",
  },
];

const profiles = [
  ["admin-single", { name: "jc", role: "admin" } as const, [node]],
  ["guest-single", { name: "guest1", role: "guest" } as const, [node]],
  ["admin-multi", { name: "jc", role: "admin" } as const, [node, edge]],
  ["guest-multi", { name: "guest1", role: "guest" } as const, [node, edge]],
  ["admin-xhttp", { name: "jc", role: "admin" } as const, [xhttpNode]],
] as const;

// A file that moved or shrank below what sbr's data probe reads would leave the
// probe proving nothing, with no sign of it on any device. In CI only, since it
// needs the network.
it.skipIf(!process.env.CI)(
  "the probe file holds the 64 KiB a data probe reads",
  { timeout: 30_000 },
  async () => {
    const r = await fetch(PROBE_URL, { headers: { range: "bytes=0-65535" } });
    expect(r.ok).toBe(true);
    const body = await r.arrayBuffer();
    expect(body.byteLength).toBeGreaterThanOrEqual(64 * 1024);
  },
);

const docker = (args: string[], timeout: number) => {
  try {
    execFileSync("docker", args, { stdio: "ignore", timeout });
    return true;
  } catch {
    return false;
  }
};

const runnable =
  Boolean(process.env.CI) ||
  (docker(["version"], 10_000) &&
    (docker(["image", "inspect", IMAGE], 10_000) ||
      docker(["pull", "--quiet", IMAGE], 120_000)));

describe.skipIf(!runnable)(`sing-box ${MIN_CORE} accepts`, () => {
  it.concurrent.each(profiles)(
    "%s",
    { timeout: 120_000 },
    async (label, user, nodes) => {
      const dir = await mkdtemp(join(tmpdir(), "jaritanet-profile-"));
      try {
        const file = join(dir, `${label}.json`);
        await writeFile(
          file,
          JSON.stringify(buildProfile(user, [...nodes], exits)),
        );
        await promisify(execFile)("docker", [
          "run",
          "--rm",
          "-v",
          `${file}:/config.json:ro`,
          "--entrypoint",
          "sing-box",
          IMAGE,
          "check",
          "-c",
          "/config.json",
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
