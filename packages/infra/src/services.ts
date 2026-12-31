/**
 * Everything this deployment runs in the cluster, said once, in TypeScript.
 *
 * This replaced a `services` map in the stack config dispatched through a
 * `kind` union. That union existed only so data could pick a constructor —
 * which is what a program does by calling one. With the data gone the union,
 * its switch, and the per-kind knowledge the stack had to hold about each
 * service (which callback path Grafana wants, which kinds take a hostname) go
 * with it: a service is now a function call, and what it needs is its
 * arguments.
 *
 * What every service still shares — an address, and possibly an OAuth client —
 * is handled once, here, from what each constructor returns. That is the part
 * that must not be hand-rolled per service: the redirect allowlist is what
 * stands between the provider and an open redirect, and deriving it from the
 * hostname the service was published at means it cannot hold a typo or keep an
 * entry for a service that moved.
 */
import type { RelyingParty } from "@jaritanet/auth";
import { createAskamastarSite } from "@jaritanet/askamastar-site";
import { createBlit } from "@jaritanet/blit";
import { createDither, createDitherWorker } from "@radiosilence/dither-pulumi";
import {
  cloudflareRanges,
  createCdnCache,
  createServiceRecord,
} from "@jaritanet/dns";
import { createFiles } from "@jaritanet/files";
import { createBtrfsMaintenance, createSamba } from "@jaritanet/home";
import { createIngressRoute, createPathAlias } from "@jaritanet/ingress";
import {
  nodeByName,
  sha256hex,
  type Deployed,
  type Route,
} from "@jaritanet/k8s";
import { createMariastew } from "@radiosilence/mariastew-pulumi";
import { createMcpGateway } from "@radiosilence/mcp-gateway-pulumi";
import { createMetamuse } from "@radiosilence/metamuse-pulumi";
import {
  createKoan,
  VERSIONS as KOAN_VERSIONS,
} from "@radiosilence/koan-pulumi";
import { createPushRelay } from "@radiosilence/koan-relay-pulumi";
import { createPhotowalkerAuth } from "@radiosilence/photowalker-auth-pulumi";
import { createSeanced } from "@radiosilence/seanced-pulumi";
import { createTransmet } from "@radiosilence/transmet-pulumi";
import { createTubele } from "@radiosilence/tubele-pulumi";
import { readFileSync } from "node:fs";
import { createMetrics, GRAFANA, TEXTFILE_DIR } from "@jaritanet/metrics";
import { createKoanDemo } from "@jaritanet/koan-demo";
import { createKoanSite } from "@jaritanet/koan-site";
import { createPoiSite } from "@jaritanet/poi-site";
import { createRadiosilenceSite } from "@jaritanet/radiosilence-site";
import { createSbrSite } from "@jaritanet/sbr-site";
import { createGroglog } from "@jaritanet/groglog";
import { createIp } from "@jaritanet/ip";
import {
  createProfileServer,
  type Exit,
  type SingboxNode,
  type VpnUser,
} from "@jaritanet/vpn";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import type { Zone } from "@jaritanet/dns";
import { MCPS } from "./mcps.ts";
import { CLOUD_NODE, KOAN_STATE, MEDIA_NODE } from "./nodes.ts";
import type { R2Bucket } from "./r2.ts";
import { VERSIONS } from "./versions.ts";

/**
 * Each node's whole core count, as the CPU limit for the published charts.
 * They default a CPU limit when none is given, and a CPU limit only throttles
 * (see `ResourcesSchema`), so they get one that nothing can exceed.
 */
const MEDIA_CORES = "6";
const CLOUD_CORES = "4";
const FILE_NODE_LABEL = "jaritanet.radiosilence.dev/file-node";

/**
 * What a Traefik limit counts by: the caller's address, which Xray's PROXY
 * header makes the real client's, and an IPv6 caller's whole /64. Stated on
 * every limit, because unstated the middlewares disagree: rateLimit counts by
 * remote address, but inFlightReq by request host, which makes it one cap
 * shared by every caller of that hostname, so one caller holding slow
 * downloads open shuts everyone else out.
 */
const PER_CALLER = { ipStrategy: { ipv6Subnet: 64 } };

/**
 * What the stack has already built by the time services are created.
 *
 * Wider than most services need, because the VPN profile server needs all of
 * it — it renders every user's credentials for every entry and exit, so it
 * cannot be constructed before the transports it describes.
 */
export type EstateContext = {
  provider: k8s.Provider;
  namespace: pulumi.Input<string>;
  zones: Zone[];
  /** Where each service is published. A name with no entry is not published. */
  hostnames: Record<string, string>;
  /** Where A records point: the gateway. */
  dnsTarget: pulumi.Output<string>;
  /** The taint on nodes that run only the VPN. */
  reservedTaint: string;
  /** The nodes a deploy goes on without; see `requireCoreNodes`. */
  satellites: string[];
  /** IngressRoute is a CRD the Traefik chart brings; routes wait on it. */
  traefik?: pulumi.Resource;
  /**
   * Where the authorization server stands. Absent → nothing that depends on
   * being able to authenticate is deployed.
   */
  authHostname?: string;
  /** Rotates the profile slug along with every other VPN credential. */
  credentialRotation: string;
  exits: Exit[];
  /** Entry nodes for the client profile — the gateway, then every edge. */
  singboxNodes: SingboxNode[];
  users: VpnUser[];
  /** Shared bot: the profile server, mariastew, the btrfs scrub and Grafana's alerts use it. */
  telegram?: { botToken: string; chatId: string };
  /** The Soulseek account slsk logs in with at start. */
  slskAccount?: { username: string; password: string };
  discogsToken?: string;
  acoustidClient?: string;
  /** koan's APNs key: push to its iOS app. See `secrets.ts`. */
  koanApnsKey?: string;
  /** photowalker's Strava app. */
  strava?: { clientId: string; clientSecret: string };
  /** Where dïther keeps its images. */
  ditherBucket: R2Bucket;
  /** Where koan keeps pictures of artists. */
  koanPictures: R2Bucket;
  /** The reader's password, and the token its private image is pulled with. */
  transmet?: { password: string; pullToken: string };
};

/**
 * One secret per relying party, generated where both halves can be handed the
 * same value — the provider registers the client with it, the service
 * authenticates with it, and neither mints its own.
 *
 * Named `<client>-oidc` because that is the name mariastew's own generator
 * used, so lifting it out here rewired who owns the credential without rotating
 * it. The name is the URN; changing it logs everybody out.
 *
 * NB: random.* resources use the default provider — passing the k8s provider
 * makes Pulumi look for `random:...` types on it and fail with "unrecognized
 * resource type".
 */
const oidcSecret = (id: string) =>
  new random.RandomPassword(`${id}-oidc`, { length: 48, special: false })
    .result;

/**
 * A service's OAuth client, paired with the secret it was handed.
 *
 * Throws rather than skipping when a service asked to be registered and nothing
 * came with it. Skipping is the worse failure: the service deploys, publishes,
 * and cannot log anybody in, with nothing anywhere reporting a fault — which is
 * exactly the shape of bug that a `kind` switch quietly falling through used to
 * produce.
 */
export function registration(d: Deployed, secret?: pulumi.Input<string>) {
  if (!d.oidc) return undefined;
  if (secret === undefined) {
    throw new Error(
      `${d.oidc.id} returned an OAuth client but was handed no secret`,
    );
  }
  return { ...d.oidc, secret };
}

/**
 * The zone a hostname belongs to, or undefined.
 *
 * Two labels, which is what makes this work here and would not elsewhere: a
 * zone with three (`example.co.uk`) is looked up as `co.uk`, finds nothing and
 * silently skips the record. `createServiceRecord` splits the same way when it
 * derives the record's own name, so fixing one half alone would only move the
 * disagreement.
 */
export function zoneFor(zones: Zone[], hostname: string) {
  return zones.find(
    (zone) => zone.name === hostname.split(".").slice(-2).join("."),
  );
}

const relayKey = (id: string) =>
  new random.RandomBytes(`koan-push-relay-${id}`, { length: 32 }).base64;

function withRouteOptions(route: Route, options: Partial<Route>): Route {
  return { ...route, ...options };
}

export function createServices(ctx: EstateContext) {
  const { provider, hostnames } = ctx;
  const ns = ctx.namespace;
  const routes: Route[] = [];
  const clients: RelyingParty[] = [];

  /** Collect what a service published and what it needs registered. */
  const add = (d: Deployed, secret?: pulumi.Output<string>) => {
    routes.push(...d.routes);
    const client = registration(d, secret);
    if (client) clients.push(client);
  };

  // --- The box that holds the disks ----------------------------------------
  // koan over the library, read-only: its web UI, GraphQL, Subsonic and MCP at
  // a hostname of its own. MCP clients sign in with koan accounts through
  // koan's own OAuth, at https://<hostname>/mcp.
  if (hostnames.koan) {
    const pictures = ctx.koanPictures;
    const picturesKey = new k8s.core.v1.Secret(
      "koan-pictures",
      {
        metadata: { name: "koan-pictures", namespace: ns },
        stringData: {
          "key-id": pictures.accessKeyId,
          secret: pictures.secretAccessKey,
        },
      },
      { provider },
    );
    const fromKey = (name: string, key: string) => ({
      name,
      valueFrom: { secretKeyRef: { name: picturesKey.metadata.name, key } },
    });
    // koan's package takes these as `pictures` from its first release after
    // 0.82.0, and refuses them until then.
    pulumi.runtime.registerResourceTransform(({ type, name, props, opts }) => {
      if (type !== "kubernetes:apps/v1:Deployment" || name !== "koan")
        return undefined;
      const template = props.spec.template;
      // koan reads its key once, at start, so a rotated one replaces the pod.
      template.metadata.annotations = {
        ...template.metadata.annotations,
        "jaritanet.radiosilence.dev/pictures-key": sha256hex(
          pictures.secretAccessKey,
        ),
      };
      const [koan] = template.spec.containers;
      koan.env = [
        ...koan.env,
        { name: "KOAN_PICTURES__ENDPOINT", value: pictures.endpoint },
        { name: "KOAN_PICTURES__REGION", value: pictures.region },
        { name: "KOAN_PICTURES__BUCKET", value: pictures.bucket },
        // Of the 10 GB R2 gives away, which every bucket shares. koan drops
        // pictures only as it stores a new one, so a lower limit takes time.
        { name: "KOAN_PICTURES__MAX_BYTES", value: "1000000000" },
        fromKey("KOAN_PICTURES__KEY_ID", "key-id"),
        fromKey("KOAN_PICTURES__SECRET", "secret"),
      ];
      return { props, opts };
    });
    // Pushes to the apps go through the relay below, as every koan server's
    // do; the chart's default leaves push on.
    createKoan(provider, ns, {
      hostname: hostnames.koan,
      image: { tag: VERSIONS.koan },
      library: { hostPath: "/mnt/kontent/music" },
      state: { hostPath: KOAN_STATE },
      // The request covers the whole working set, which is mostly the mapped
      // library database: koan is the last thing that should be reclaimed.
      resources: {
        requests: { cpu: "625m", memory: "3840Mi" },
        limits: { cpu: MEDIA_CORES, memory: "6Gi" },
      },
      nodeSelector: { "kubernetes.io/hostname": MEDIA_NODE },
      // The ingress route backs onto `<prefix>-service`.
      service: { name: "koan-service" },
    });
    // The package names the Service outright; routes here name a prefix.
    add({ routes: [{ service: "koan", hostname: hostnames.koan }] });
  }
  // koan's public demo. On the gateway, so signing in to it does not depend on
  // the home uplink.
  if (hostnames["koan-demo"]) {
    add(
      createKoanDemo(provider, ns, {
        hostname: hostnames["koan-demo"],
        koanImage: KOAN_VERSIONS.koan,
        node: CLOUD_NODE,
        cpuLimit: CLOUD_CORES,
      }),
    );
  }
  // The push relay every koan server pushes to the apps through, this one's
  // included: only it holds Apple's key. On the gateway: it
  // is public, and the home uplink dropping should not stop every phone's
  // pushes.
  if (hostnames["koan-push-relay"] && ctx.koanApnsKey) {
    // Generated once and kept in state. The token key is never rotated: the
    // relay's revocation table is keyed by it. A new handle key is added
    // beside this one, never in its place.
    const apnsPem = pulumi.secret(ctx.koanApnsKey);
    new k8s.core.v1.Secret(
      "koan-push-relay",
      {
        metadata: { name: "koan-push-relay", namespace: ns },
        stringData: {
          "token-key": relayKey("token-key"),
          "handle-key-1": relayKey("handle-key-1"),
          "apns-key": apnsPem,
        },
      },
      { provider },
    );
    // The relay reads its APNs key once, at start, so the pod carries the
    // key's hash and a rotated key replaces it.
    const keyHash = sha256hex(apnsPem);
    pulumi.runtime.registerResourceTransform(({ type, name, props, opts }) => {
      if (
        type !== "kubernetes:apps/v1:Deployment" ||
        name !== "koan-push-relay"
      )
        return undefined;
      const template = props.spec.template;
      template.metadata.annotations = {
        ...template.metadata.annotations,
        "jaritanet.radiosilence.dev/apns-key": keyHash,
      };
      return { props, opts };
    });
    // Floods stop at Traefik, per caller (`PER_CALLER`), before they reach
    // the relay: a little above the relay's own per-address allowances,
    // which still apply behind these.
    const relayMiddleware = (name: string, spec: object) =>
      new k8s.apiextensions.CustomResource(
        `koan-push-relay-${name}`,
        {
          apiVersion: "traefik.io/v1alpha1",
          kind: "Middleware",
          metadata: { name: `koan-push-relay-${name}`, namespace: ns },
          spec,
        },
        { provider, dependsOn: ctx.traefik ? [ctx.traefik] : [] },
      ).metadata.name;
    const middlewares = [
      relayMiddleware("rate", {
        rateLimit: {
          average: 150,
          period: "1s",
          burst: 300,
          sourceCriterion: PER_CALLER,
        },
      }),
      relayMiddleware("in-flight", {
        inFlightReq: { amount: 100, sourceCriterion: PER_CALLER },
      }),
    ];
    // The team key the koan server uses, on both gateways: production for
    // TestFlight and App Store builds, sandbox for development builds. A
    // production registration needs an App Attest assertion (the chart's
    // default), so a made-up token cannot reach the gateway release builds
    // depend on.
    const apnsKey = { keyId: "HRXQWC44VS", secretKey: "apns-key" };
    const relay = createPushRelay(provider, ns, hostnames["koan-push-relay"], {
      existingSecret: "koan-push-relay",
      apns: { teamId: "2256Q92VF2", production: apnsKey, sandbox: apnsKey },
      store: { hostPath: "/var/lib/koan-push-relay" },
      nodeSelector: { "kubernetes.io/hostname": CLOUD_NODE },
      // Generous while there are few devices and the behaviour of real
      // servers is unknown: five times the relay's per-server and
      // per-device defaults. The proof and refused-token limits stay at the
      // relay's own, since those are what stand between made-up tokens and
      // Apple's view of the key.
      limits: {
        handleAlertsPerHour: 30,
        handleWakesPerHour: 60,
        deviceAlertsPerHour: 100,
        deviceWakesPerHour: 150,
      },
    });
    add({
      routes: relay.routes.map((route) =>
        withRouteOptions(route, { middlewares }),
      ),
    });
  }
  add(
    createFiles(provider, "files", {
      hostname: hostnames.files,
      node: MEDIA_NODE,
    }),
  );
  add(
    createAskamastarSite(provider, "askamastar-site", {
      hostname: hostnames["askamastar-site"],
    }),
  );
  add(createBlit(provider, "blit", { hostname: hostnames.blit }));
  add(createGroglog(provider, "groglog", { hostname: hostnames.groglog }));
  add(
    createRadiosilenceSite(provider, "radiosilence-site", {
      hostname: hostnames["radiosilence-site"],
    }),
  );
  add(createPoiSite(provider, "poi-site", { hostname: hostnames["poi-site"] }));
  add(
    createKoanSite(provider, "koan-site", { hostname: hostnames["koan-site"] }),
  );
  // The storybook of the kōan kit for web, which the koan.rocks image carries under
  // /ui: a host of its own on the same workload, the prefix added on the way
  // in, so the pages and their relative assets resolve as they do at /ui/.
  // ui.koan.rocks was its first host, and is the one published versions of the
  // kit link to.
  for (const [name, spec] of [
    ["koan-kit", { addPrefix: { prefix: "/ui" } }],
    [
      "koan-ui",
      {
        redirectRegex: {
          regex: "^https?://[^/]+/(.*)",
          replacement: `https://${hostnames["koan-kit"]}/\${1}`,
          permanent: true,
        },
      },
    ],
  ] as const) {
    if (!hostnames[name]) continue;
    const middleware = new k8s.apiextensions.CustomResource(
      `${name}-middleware`,
      {
        apiVersion: "traefik.io/v1alpha1",
        kind: "Middleware",
        metadata: { name: `${name}-middleware`, namespace: ns },
        spec,
      },
      { provider, dependsOn: ctx.traefik ? [ctx.traefik] : [] },
    ).metadata.name;
    add({
      routes: [
        {
          service: "koan-site",
          hostname: hostnames[name],
          middlewares: [middleware],
        },
      ],
    });
  }
  {
    const site = createSbrSite(provider, "sbr-site", {
      hostname: hostnames["sbr-site"],
      namespace: ns,
      traefik: ctx.traefik,
    });
    // Each request for the OpenWrt feeds costs the VPS a fetch from GitHub
    // as well as the answer. An update and an install are a few requests, so
    // this bounds a script pulling packages in a loop, not a router.
    const middleware = (name: string, spec: object) =>
      new k8s.apiextensions.CustomResource(
        `sbr-site-openwrt-feed-${name}`,
        {
          apiVersion: "traefik.io/v1alpha1",
          kind: "Middleware",
          metadata: { name: `sbr-site-openwrt-feed-${name}`, namespace: ns },
          spec,
        },
        { provider, dependsOn: ctx.traefik ? [ctx.traefik] : [] },
      ).metadata.name;
    const limits = [
      middleware("rate", {
        rateLimit: {
          average: 30,
          period: "1m",
          burst: 30,
          sourceCriterion: PER_CALLER,
        },
      }),
      middleware("in-flight", {
        inFlightReq: { amount: 4, sourceCriterion: PER_CALLER },
      }),
    ];
    add({
      routes: site.routes.map((route) =>
        route.external
          ? withRouteOptions(route, {
              middlewares: [...limits, ...(route.middlewares ?? [])],
            })
          : route,
      ),
    });
  }

  // Callers' own addresses and where they are, answered from the VPS.
  if (hostnames.ip) {
    add(createIp(provider, ns, { hostname: hostnames.ip, node: CLOUD_NODE }));
  }

  // Signs photowalker in to Strava. Each user needs it once, and then when a
  // sign-in is renewed, so the limit bounds a script guessing at codes or
  // using up what Strava allows the app.
  if (hostnames["photowalker-auth"] && ctx.strava) {
    const middleware = (name: string, spec: object) =>
      new k8s.apiextensions.CustomResource(
        `photowalker-auth-${name}`,
        {
          apiVersion: "traefik.io/v1alpha1",
          kind: "Middleware",
          metadata: { name: `photowalker-auth-${name}`, namespace: ns },
          spec,
        },
        { provider, dependsOn: ctx.traefik ? [ctx.traefik] : [] },
      ).metadata.name;
    const middlewares = [
      middleware("rate", {
        rateLimit: {
          average: 20,
          period: "1m",
          burst: 20,
          sourceCriterion: PER_CALLER,
        },
      }),
      middleware("in-flight", {
        inFlightReq: { amount: 4, sourceCriterion: PER_CALLER },
      }),
    ];
    const auth = createPhotowalkerAuth(
      provider,
      ns,
      hostnames["photowalker-auth"],
      {
        clientId: ctx.strava.clientId,
        clientSecret: pulumi.secret(ctx.strava.clientSecret),
        affinity: nodeByName(CLOUD_NODE),
      },
    );
    add({
      routes: auth.routes.map((route) =>
        withRouteOptions(route, { middlewares }),
      ),
    });
  }

  // A daily London station game. Its boards and players' records are one
  // SQLite file on the VPS's disk, so it is pinned there and runs one replica.
  if (hostnames.tubele) {
    add(
      createTubele(provider, ns, {
        hostname: hostnames.tubele,
        node: CLOUD_NODE,
        limits: { cpu: CLOUD_CORES, memory: "256Mi" },
        requests: { cpu: "10m", memory: "32Mi" },
      }),
    );
  }

  // An image host: albums uploaded behind sign-in, shared by unlisted links.
  // Accounts are its own, by invite; the first admin is made on /setup with
  // the code its log shows while it has no account.
  // On the VPS, so the images people are sent do not depend on the home
  // uplink. They are in R2, with recent ones cached on the VPS's disk so
  // popular links cost no round trip. Uploads stop while that disk has less
  // than 12 GiB free: the kubelet starts evicting at 10% of the 75 GB root,
  // and the rest of the estate lives there.
  if (hostnames.dither) {
    // What its invites are signed with: kept in its Secret, never with the
    // copies of its database in the bucket, so the bucket alone forges none.
    // Replacing it withdraws every invite already sent.
    const signingKey = new random.RandomBytes("dither-signing-key", {
      length: 32,
    }).base64;
    const workerToken = new random.RandomPassword("dither-worker-token", {
      length: 48,
      special: false,
    }).result;
    // dither reads the bucket's key only as it starts, and its chart does not
    // restart it for a new one.
    pulumi.runtime.registerStackTransformation(
      ({ type, name, props, opts }) => {
        if (type !== "kubernetes:apps/v1:Deployment" || name !== "dither")
          return undefined;
        props.spec.template.metadata.annotations[
          "jaritanet.radiosilence.dev/bucket-key"
        ] = sha256hex(pulumi.output(ctx.ditherBucket.accessKeyId));
        return { props, opts };
      },
    );
    const dither = createDither(provider, ns, {
      hostname: hostnames.dither,
      node: CLOUD_NODE,
      signingKey,
      minFreeBytes: 12 * 1024 ** 3,
      bucket: {
        url: `s3://${ctx.ditherBucket.bucket}`,
        endpoint: ctx.ditherBucket.endpoint,
        region: ctx.ditherBucket.region,
        accessKeyId: ctx.ditherBucket.accessKeyId,
        secretAccessKey: ctx.ditherBucket.secretAccessKey,
      },
      diskCacheBytes: 4 * 1024 ** 3,
      // Behind Cloudflare (`createCdnCache` below), the visitor its view
      // counts go by is the one Cloudflare names.
      trustedProxies: cloudflareRanges(),
      addressHeader: "CF-Connecting-IP",
      limits: { cpu: CLOUD_CORES, memory: "1536Mi" },
      requests: { cpu: "10m", memory: "64Mi" },
      workerToken,
      cameras: { address: ctx.dnsTarget },
    });
    // A camera that uploads to Frame.io is given this server's address for
    // `api.frame.io`. Only dither has the certificate its owner put on the
    // camera, so TLS goes through unopened, with the camera's address in a
    // PROXY header for dither's own limits.
    new k8s.apiextensions.CustomResource(
      "dither-cameras",
      {
        apiVersion: "traefik.io/v1alpha1",
        kind: "IngressRouteTCP",
        metadata: { name: "dither-cameras", namespace: ns },
        spec: {
          entryPoints: ["websecure"],
          routes: [
            {
              match: "HostSNI(`api.frame.io`)",
              services: [
                {
                  name: "dither-cameras",
                  port: 443,
                  proxyProtocol: { version: 2 },
                },
              ],
            },
          ],
          tls: { passthrough: true },
        },
      },
      { provider, dependsOn: ctx.traefik ? [ctx.traefik] : [] },
    );
    // Processing happens off the VPS, on the media node's otherwise idle
    // cores, fetching uploads over the cluster network. One worker to start;
    // more nodes join by adding another. Four of lady's six cores, leaving
    // the rest to the media services.
    createDitherWorker(provider, ns, {
      name: MEDIA_NODE,
      node: MEDIA_NODE,
      queue: dither.queue,
      token: workerToken,
      limits: { cpu: "4", memory: "4Gi" },
      videoThreads: 4,
    });
    // The worker reads uploads from R2 and puts what it makes there itself, at
    // URLs dither signs. It runs ffmpeg on what people upload, so Cloudflare's
    // addresses, which R2 answers on, are all it may reach beyond the cluster.
    // Every Cloudflare customer shares them, so what keeps an upload from
    // calling out is dither's sandbox, which gives ffmpeg no sockets.
    // The chart's `externalBucket` would open every address. Naming the host instead
    // (`toFQDNs`) sends the pod's lookups through Cilium's DNS proxy, which gets
    // no answers on the media node, and the worker then cannot find its queue.
    new k8s.apiextensions.CustomResource(
      "dither-worker-bucket",
      {
        apiVersion: "cilium.io/v2",
        kind: "CiliumNetworkPolicy",
        metadata: { name: "dither-worker-bucket", namespace: ns },
        spec: {
          endpointSelector: { matchLabels: { app: "dither-worker" } },
          egress: [
            {
              toCIDR: cloudflareRanges(),
              toPorts: [{ ports: [{ port: "443", protocol: "TCP" }] }],
            },
          ],
        },
      },
      { provider, dependsOn: ctx.traefik ? [ctx.traefik] : [] },
    );
    // A flood from one address stops at Traefik. Behind Cloudflare that
    // address is an edge's, shared by everyone it serves, but only cache
    // misses and the signed-in app reach the origin. Generous, since an album
    // page asks for every image on it at once and an upload is a request
    // per chunk; it bounds a caller with few addresses, not a crowd.
    const middleware = (name: string, spec: object) =>
      new k8s.apiextensions.CustomResource(
        `dither-${name}`,
        {
          apiVersion: "traefik.io/v1alpha1",
          kind: "Middleware",
          metadata: { name: `dither-${name}`, namespace: ns },
          spec,
        },
        { provider, dependsOn: ctx.traefik ? [ctx.traefik] : [] },
      ).metadata.name;
    const middlewares = [
      middleware("rate", {
        rateLimit: {
          average: 200,
          period: "1s",
          burst: 600,
          sourceCriterion: PER_CALLER,
        },
      }),
      middleware("in-flight", {
        inFlightReq: { amount: 200, sourceCriterion: PER_CALLER },
      }),
    ];
    // Through Cloudflare, so a link posted somewhere busy is answered from
    // its cache: dither marks public pages and files as cacheable, and
    // everything signed in as not.
    add({
      ...dither,
      routes: dither.routes.map((route) =>
        withRouteOptions(route, { middlewares, proxied: true }),
      ),
    });
    const zone = zoneFor(ctx.zones, hostnames.dither);
    if (!zone) {
      throw new Error(`${hostnames.dither} is in no configured zone`);
    }
    createCdnCache(zone, hostnames.dither);
  }

  // The media drive is a btrfs RAID1 pool. Only music is snapshotted: the rest
  // is replaceable, and a snapshot of the download directories would hold on
  // to every finished torrent until it expired.
  createBtrfsMaintenance(
    provider,
    ns,
    {
      mount: "/mnt/kontent",
      snapshot: {
        subvolume: "/mnt/kontent/music",
        dir: "/mnt/kontent/.snapshots/music",
      },
      metricsDir: TEXTFILE_DIR,
    },
    MEDIA_NODE,
    ctx.telegram && {
      botToken: pulumi.secret(ctx.telegram.botToken),
      chatId: ctx.telegram.chatId,
    },
  );

  // What lady serves off the media drive. Shares are anonymous — `map to guest`
  // turns unknown users into `guestAccount`, which must own the files or every
  // read fails — and reachable only from NetBird and the LAN, never the
  // internet. jc owns /mnt/kontent, and is uid/gid 1000 on the node.
  //
  // Paths are under the mount, so an unmounted drive means the hostPath type
  // `Directory` finds nothing and the pod stays Pending rather than serving an
  // empty share.
  //
  // No hostname: SMB is not HTTP, and the share is reached on the node's own
  // interfaces.
  createSamba(
    provider,
    ns,
    {
      guestAccount: "jc",
      // What faces the house on lady. Avahi answers mDNS here and nowhere
      // else, so the Apple TV finds the shares without needing NetBird to
      // reach a box on the same switch.
      lanInterface: "eno1",
      shares: [
        { name: "music", hostPath: "/mnt/kontent/music" },
        { name: "movies", hostPath: "/mnt/kontent/movies" },
        { name: "tv", hostPath: "/mnt/kontent/tv" },
        { name: "dl", hostPath: "/mnt/kontent/dl" },
      ],
    },
    MEDIA_NODE,
  );

  // --- metamuse -------------------------------------------------------------
  // Music metadata gathered from public sources: for the gateway's MCP clients
  // and kōan's server, which reach it in the cluster without a key, and for
  // kōan's apps, which reach it at its hostname with one. On the VPS: its cache
  // is small, and it works while the home connection is down.
  let metamuseKey: pulumi.Output<string> | undefined;
  if (hostnames.metamuse) {
    metamuseKey = new random.RandomPassword("metamuse-key", {
      length: 40,
      special: false,
    }).result;
    add(
      createMetamuse(provider, ns, {
        node: CLOUD_NODE,
        callers: [
          // The public demo has the same name, and only its instance differs.
          {
            "app.kubernetes.io/name": "koan",
            "app.kubernetes.io/instance": "koan",
          },
          { app: "mcp-gateway" },
        ],
        published: { hostname: hostnames.metamuse, key: metamuseKey },
        discogsToken: ctx.discogsToken && pulumi.secret(ctx.discogsToken),
        limits: { cpu: CLOUD_CORES, memory: "256Mi" },
        requests: { cpu: "10m", memory: "64Mi" },
      }),
    );
  }

  // --- The MCP gateway ------------------------------------------------------
  // No identity provider, no gateway: the dashboard signs people in through it,
  // and one that cannot would front every backend with no way to say who is
  // asking.
  if (hostnames["mcp-gateway"] && ctx.authHostname) {
    const secret = oidcSecret("mcp-gateway");
    add(
      createMcpGateway(
        provider,
        ns,
        {
          replicas: 2,
          // Hydra and its Postgres, together and off the home box.
          node: CLOUD_NODE,
          limits: { cpu: CLOUD_CORES, memory: "1Gi" },
          requests: { cpu: "10m", memory: "32Mi" },
          mcps: MCPS,
        },
        {
          hostname: hostnames["mcp-gateway"],
          oidcClientId: "mcp-gateway",
          oidcClientSecret: secret,
          authHostname: ctx.authHostname,
          // The gateway itself is admitted to both ports by the package. Hydra's
          // admin API authenticates no caller, so beyond the gateway only the
          // login provider reaches it. The public API is reached through
          // Traefik, except by transmet's backchannel below, which this entry
          // pairs with.
          hydraCallers: {
            admin: [{ app: "auth" }],
            public: [
              { "app.kubernetes.io/name": "traefik" },
              ...(hostnames.transmet && ctx.transmet && ctx.authHostname
                ? [{ app: "transmet" }]
                : []),
            ],
          },
        },
      ),
      secret,
    );
    // Hydra's public API shares the identity provider's hostname, split by
    // path: this claims the bare host and the provider claims the specific
    // paths within it. Admin stays in-cluster, with no route at all.
    routes.push({
      service: "mcp-gateway-hydra",
      hostname: ctx.authHostname,
    });
    // MCP clients look for RFC 8414 metadata first, and some never fall
    // back to OpenID discovery: without this, signing in stopped before the
    // browser opened.
    createPathAlias(ctx.provider, "oauth-as-metadata", {
      hostname: ctx.authHostname,
      from: "/.well-known/oauth-authorization-server",
      to: "/.well-known/openid-configuration",
      service: "mcp-gateway-hydra-service",
      namespace: ctx.namespace,
      traefik: ctx.traefik,
    });
  }

  // --- mariastew ------------------------------------------------------------
  // A write endpoint onto the media library is not published without a way to
  // authenticate, so an unconfigured one is not deployed rather than deployed
  // open.
  if (hostnames.mariastew && ctx.authHostname) {
    const secret = oidcSecret("mariastew");
    add(
      createMariastew(
        provider,
        ns,
        {
          // Television and film only, which is what makes the scene-garbage
          // filter global — there is no album art to protect, so one list
          // serves every download. Each root is both the pod's mount and a
          // root the picker browses, declared once.
          roots: [
            { name: "tv", hostPath: "/mnt/kontent/tv" },
            { name: "movies", hostPath: "/mnt/kontent/movies" },
          ],
          limits: { cpu: MEDIA_CORES, memory: "1Gi" },
          requests: { cpu: "10m", memory: "32Mi" },
          aria2: {
            limits: { cpu: MEDIA_CORES, memory: "2Gi" },
            requests: { cpu: "10m", memory: "32Mi" },
          },
        },
        {
          hostname: hostnames.mariastew,
          nodeLabel: FILE_NODE_LABEL,
          oidcClientSecret: secret,
          oidc: {
            issuer: `https://${ctx.authHostname}`,
            clientId: "mariastew",
          },
          telegram: ctx.telegram
            ? {
                botToken: pulumi.secret(ctx.telegram.botToken),
                chatId: ctx.telegram.chatId,
              }
            : undefined,
        },
      ),
      secret,
    );
  }

  // --- transmet -------------------------------------------------------------
  // A comic reader whose image carries every page, so it needs no volume and
  // runs on the VPS, next to the uplink, rather than on the media node. Its
  // password works without the provider, so sign-on is added when there is
  // one rather than being a condition of deploying.
  if (hostnames.transmet && ctx.transmet) {
    const secret = ctx.authHostname ? oidcSecret("transmet") : undefined;
    add(
      createTransmet(provider, ns, {
        hostname: hostnames.transmet,
        password: pulumi.secret(ctx.transmet.password),
        registry: {
          username: "radiosilence",
          token: pulumi.secret(ctx.transmet.pullToken),
        },
        nodeSelector: { "kubernetes.io/hostname": CLOUD_NODE },
        limits: { cpu: CLOUD_CORES, memory: "1Gi" },
        requests: { cpu: "10m", memory: "32Mi" },
        oidc: secret && {
          issuer: `https://${ctx.authHostname}`,
          clientId: "transmet",
          clientSecret: secret,
          // transmet shares the VPS with the ingress, and Cilium drops a pod's
          // traffic to its own node's public address, so codes are exchanged
          // with Hydra directly. The mcp-gateway chart names these, and its
          // `hydraCallers` above admits this pod.
          backchannel: {
            url: "http://mcp-gateway-hydra-service",
            podLabels: { app: "mcp-gateway-hydra" },
            port: 4444,
          },
        },
      }),
      secret,
    );
  }

  // --- slsk -----------------------------------------------------------------
  // The Soulseek client. It writes into the music library, so like mariastew
  // it is not deployed without a way to authenticate. It runs where the library
  // is, shares all of it, and files what it fetches into it — koan picks
  // new albums up from there like anything else.
  //
  // Sift reads the same config the laptop does, so an album
  // lands under the same path whichever machine fetched it.
  if (hostnames.slsk && ctx.authHostname) {
    const secret = oidcSecret("slsk");
    add(
      createSeanced(
        provider,
        ns,
        {
          image: { tag: VERSIONS.seanced },
          // One volume, the whole drive, so an import is a rename rather than
          // a copy between mounts. The service will not start while the
          // library is missing, which is what an unmounted drive looks like.
          mediaRoot: "/mnt/kontent",
          library: "/mnt/kontent/music",
          downloads: "/mnt/kontent/slsk",
          beetsConfig: readFileSync(
            new URL("./sift.yaml", import.meta.url),
            "utf8",
          ),
          // Imports burst: the decode check and ReplayGain pass run over a
          // whole album at once, and a hi-res album went past 1Gi and was
          // OOM-killed mid-import.
          limits: { cpu: MEDIA_CORES, memory: "4Gi" },
          requests: { cpu: "1500m", memory: "608Mi" },
        },
        {
          hostname: hostnames.slsk,
          node: MEDIA_NODE,
          oidc: { issuer: `https://${ctx.authHostname}`, clientId: "slsk" },
          oidcClientSecret: secret,
          // Generated once and kept in state: a new seal key would orphan the
          // stored credentials.
          sealKey: new random.RandomBytes("slsk-seal-key", { length: 32 })
            .base64,
          account: ctx.slskAccount && {
            username: pulumi.secret(ctx.slskAccount.username),
            password: pulumi.secret(ctx.slskAccount.password),
          },
          discogsToken: ctx.discogsToken && pulumi.secret(ctx.discogsToken),
          acoustidClient:
            ctx.acoustidClient && pulumi.secret(ctx.acoustidClient),
        },
      ),
      secret,
    );
  }

  // --- Metrics --------------------------------------------------------------
  // There was no history of anything: k3s ships metrics-server, so `kubectl
  // top` answers with fifteen seconds of instantaneous CPU, no retention and no
  // disk IO at all. #166/#168 were diagnosed by guessing at resource ceilings
  // nobody had measured.
  //
  // The store and Grafana's own state are directories on the gateway, so both
  // pin there — the home box is exactly where the dashboard must not live,
  // since its uplink dropping is when the graphs are most wanted.
  {
    const metricsConf = {
      storageNode: "sympathy",
      nodeTaints: [ctx.reservedTaint],
      nodesDown: ctx.satellites.length,
      vmsingle: {
        // Order of 10k series across both nodes with cAdvisor included, at a
        // 30s scrape, is single-digit GB a year on VictoriaMetrics'
        // compression.
        retention: "1y",
      },
    };
    if (hostnames.metrics && ctx.authHostname) {
      const secret = oidcSecret("metrics");
      createMetrics(provider, ns, metricsConf, {
        hostname: hostnames.metrics,
        authHostname: ctx.authHostname,
        clientId: "metrics",
        clientSecret: secret,
        telegram: ctx.telegram && {
          botToken: pulumi.secret(ctx.telegram.botToken),
          chatId: ctx.telegram.chatId,
        },
      });
      routes.push({ service: GRAFANA, hostname: hostnames.metrics });
      clients.push({
        id: "metrics",
        name: "metrics",
        // Grafana's callback path is fixed by Grafana, not by us.
        redirectUri: `https://${hostnames.metrics}/login/generic_oauth`,
        secret,
      });
    } else {
      createMetrics(provider, ns, metricsConf);
    }
  }

  // --- The sing-box subscription server -------------------------------------
  // Nothing to serve without a hostname or without entries to describe, so this
  // is skipped rather than fatal — a profile server holding no profiles is
  // worse than one that is not there.
  //
  // Deliberately not on blit.cc: FortiGuard rates it "Other Adult Materials",
  // so a filtered network — exactly the network a VPN profile is wanted on —
  // blocks the device from fetching its own subscription.
  const profileHost = hostnames["singbox-profiles"];
  if (profileHost && ctx.singboxNodes.length) {
    // Generated rather than carried as a secret, and rotated by the same value
    // that reissues every other VPN credential. It was the one credential
    // outside that mechanism — a separate thing to hold, in a separate place,
    // that had to be changed by hand to move the URLs.
    const slug = new random.RandomString(
      "singbox-slug",
      {
        length: 32,
        special: false,
        upper: false,
        keepers: { rotation: ctx.credentialRotation },
      },
      { additionalSecretOutputs: ["result"] },
    );
    createProfileServer(provider, ns, ctx.users, ctx.singboxNodes, {
      slug: slug.result,
      node: CLOUD_NODE,
      exits: ctx.exits,
      hostname: profileHost,
      telegram: ctx.telegram
        ? {
            botToken: pulumi.secret(ctx.telegram.botToken),
            chatId: ctx.telegram.chatId,
          }
        : undefined,
    });
    routes.push({ service: "singbox-profiles", hostname: profileHost });
  }

  return { routes, clients, metamuseKey };
}

/**
 * Give a set of routes an A record and an IngressRoute, and report them.
 *
 * Takes every route the stack has in one call rather than one call per source:
 * a hostname can be answered by two workloads — the identity provider shares
 * Hydra's, split by path — and an A record is per hostname where an
 * IngressRoute is per route. Two calls made the record twice, and Pulumi
 * refused the duplicate URN.
 *
 * A service published at a second hostname (dither's share-link domain) gets
 * a route named after that hostname; its first keeps the service's name, so
 * adding a hostname never renames a route already deployed. The service is
 * reported at its first hostname.
 */
export function publishRoutes(ctx: EstateContext, routes: Route[]) {
  const published: Record<string, { hostname: string; service: string }> = {};
  const recorded = new Set<string>();

  for (const route of routes) {
    const zone = zoneFor(ctx.zones, route.hostname);
    if (zone && !recorded.has(route.hostname)) {
      recorded.add(route.hostname);
      createServiceRecord(ctx.dnsTarget, zone, route.hostname, route.proxied);
    }
    const again = route.service in published;
    createIngressRoute(
      ctx.provider,
      route.service,
      route.hostname,
      ctx.namespace,
      ctx.traefik,
      {
        paths: route.paths,
        priority: route.priority,
        middlewares: route.middlewares,
        dependsOn: route.dependsOn,
        external: route.external,
        ...(again && {
          name: `${route.service}-${route.hostname.replaceAll(".", "-")}`,
        }),
      },
    );
    published[route.service] ??= {
      hostname: route.hostname,
      service: `${route.service}-service`,
    };
  }

  return published;
}
