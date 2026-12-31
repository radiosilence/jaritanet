import {
  authRoutes as authProviderPaths,
  createAuth,
  createRegistrationLimit,
  registrationRoute,
} from "@jaritanet/auth";
import {
  createBlueskyRecords,
  createFastmailRecords,
  createPagesRecord,
  createServiceRecord,
  resolveZones,
} from "@jaritanet/dns";
import {
  createCilium,
  createK3sUpgrades,
  readK3sAgentToken,
} from "@jaritanet/hetzner";
import {
  createIngress,
  createIngressRoute,
  createRedirectMiddleware,
} from "@jaritanet/ingress";
import {
  createEntrySite,
  createExit,
  createHysteria,
  createUnbound,
  createXray,
  type Hosts,
  deriveExitPort,
  type EntryKeys,
  type EntryPlacement,
  parseVpnUsers,
  type SingboxNode,
  siteHostnames,
  type VpnUser,
} from "@jaritanet/vpn";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { warnUnlessCleanMain } from "./checkout.ts";
import { requireCoreNodes } from "./core-nodes.ts";
import { secrets } from "./secrets.ts";
import {
  ADMIN_SSH_KEY,
  auth as authConf,
  bluesky,
  cloudflare,
  edges,
  entryNodes,
  exits as exitConfs,
  fastmail,
  gateway as gatewayConf,
  hostnames,
  MANAGED_BY,
  NAMESPACE,
  pagesSites,
  backups,
  telegram,
  traefik,
  VPN_ENTRY_LABEL,
  VPN_RESERVED_TAINT,
  zones as zoneConfs,
} from "./stack.ts";
import { createEdge } from "./edge.ts";
import { CLOUD_NODE, KOAN_STATE, MEDIA_NODE } from "./nodes.ts";
import { createEntryNode } from "./entry-node.ts";
import { createMeshRouting, stageNetbird } from "./netbird-host.ts";
import { createBackup } from "./backup.ts";
import {
  createNetbird,
  NetbirdCredentials,
  STATE_PATH,
  STUN_PORT,
  storeId,
  UID,
} from "./netbird.ts";
import { createGateway } from "./gateway.ts";
import { protectIrreplaceable } from "./protect.ts";
import { createR2 } from "./r2.ts";
import type { Route } from "@jaritanet/k8s";
import { createHostCommand } from "@jaritanet/remote";
import {
  createServices,
  type EstateContext,
  publishRoutes,
  zoneFor,
} from "./services.ts";
import { createRecoveryAccess } from "./recovery-access.ts";

export default async function () {
  warnUnlessCleanMain();
  protectIrreplaceable();
  const zones = resolveZones(zoneConfs, cloudflare.accountId);
  const createBucket = createR2(cloudflare.accountId);
  // The artists' pictures koan serves. It has no backup, since each can be
  // fetched again.
  const koanPictures = createBucket("koan-pictures");
  const ditherBucket = createBucket("jaritanet-dither");
  // A Mac's restic repository. Its password is not known here, and nothing in the
  // cluster uses the bucket.
  const agentBackups = createBucket("agent-backups");

  // sing-box nodes for the edges. The gateway and the entry nodes are prepended
  // once their transports are known, so the gateway leads the picker.
  const edgeNodes: SingboxNode[] = [];

  // The VPN roster. No `vpnUsers` → a single implicit owner-admin, so the
  // multi-user path is exercised uniformly and old single-owner deploys keep
  // full access. A trailing `+` in the secret marks an admin; the rest are guests.
  const roster = secrets.vpnUsers ? parseVpnUsers(secrets.vpnUsers) : [];
  const users: VpnUser[] =
    roster.length > 0 ? roster : [{ name: "owner", role: "admin" }];

  // Resolve each exit's host port once (derived from the name unless set), so
  // the identical port is used at the ss server and the client outbound.
  // Uniqueness is asserted per node, not globally: the port is bound on the
  // exit's own host, so two exits only clash when they share a machine.
  const resolvedExits = exitConfs.map((e) => ({
    country: e.country,
    method: e.method,
    name: e.name,
    node: e.node,
    port: e.port ?? deriveExitPort(e.name),
    server: e.server,
  }));
  // Each exit presents a distinct machine address.
  const exitNodes = resolvedExits.map((e) => e.node);
  if (new Set(exitNodes).size !== exitNodes.length) {
    throw new Error("two exits share a node: a machine hosts one exit");
  }
  // The gateway is unconditional: it is the box that provides the cluster, and
  // its token is a required secret.
  const gw = createGateway(gatewayConf, {
    adminSshKey: ADMIN_SSH_KEY,
    clusterName: NAMESPACE,
    proToken: secrets.ubuntuProToken,
  });

  const hosts: Hosts = {
    addresses: [
      gw.server.ipv4Address,
      gw.server.ipv6Address,
      ...entryNodes.flatMap(({ host, ipv6 }) => (ipv6 ? [host, ipv6] : [host])),
    ],
    // What a client on the VPN uses there: SSH, the websites, the Kubernetes
    // API, and NetBird's STUN and direct connections.
    tcp: [22, 80, 443, 6443],
    udp: [STUN_PORT, 41820],
  };

  for (const edge of edges) {
    const e = createEdge(
      edge,
      users,
      hosts,
      ADMIN_SSH_KEY,
      secrets.ubuntuProToken,
      gw.sshKey,
    );
    const hostname = `${edge.name}.${edge.zone}`;
    const zone = zones.find((z) => z.name === edge.zone);
    if (zone) {
      createServiceRecord(e.vpsIp, zone, hostname);
    }
    edgeNodes.push({
      name: edge.name,
      // The literal IP, not `hostname`: the profile detours every resolver
      // through the tunnel, so resolving an edge's name needs the tunnel that
      // needs the name. The A record stays for humans.
      server: e.vpsIp,
      hysteria: {
        altPorts: edge.hysteria.altPorts,
        certificate: e.hysteria.certificate,
        obfsPassword: e.hysteria.obfsPassword,
        passwords: e.hysteria.passwords,
        port: edge.hysteria.port,
        sni: edge.hysteria.sni,
      },
      reality: {
        publicKey: e.xray.publicKey,
        serverNames: [edge.reality.serverName],
        shortId: e.xray.shortId,
        uuids: e.xray.uuids,
      },
    });
  }

  // --- DNS: zone modules (fastmail, bluesky) ---
  for (const zone of zones) {
    for (const mod of zone.modules) {
      if (mod === "fastmail") {
        createFastmailRecords(zone, fastmail);
      } else {
        createBlueskyRecords(zone, bluesky);
      }
    }
  }

  // --- DNS: projects on GitHub Pages ---
  for (const hostname of pagesSites) {
    const zone = zoneFor(zones, hostname);
    if (!zone) throw new Error(`${hostname} is in no configured zone`);
    createPagesRecord(zone, hostname);
  }

  // --- Kubernetes provider ---
  // The cluster runs on the gateway itself, and the same `pulumi up` that
  // creates the server produces this kubeconfig — no secret round-trip, and
  // nothing for a human to rotate.
  //
  // Replacing this provider replaces every resource created through it. With an
  // identifier it is replaced only when that changes, so the cluster is the server
  // it runs on, and a new kubeconfig for the same server updates the provider in
  // place. Without one, a kubeconfig with another certificate authority counts as
  // another cluster. The identifier has to be in the state before that happens: a
  // deploy that adds it and changes the kubeconfig together still replaces.
  const kubeconfig = gw.k3s.kubeconfig;
  const satellites = entryNodes
    .filter((node) => node.satellite)
    .map((node) => node.name);
  requireCoreNodes(kubeconfig, satellites);

  const provider = new k8s.Provider(
    "provider",
    { clusterIdentifier: gw.server.id, kubeconfig, namespace: NAMESPACE },
    {
      dependsOn: [gw.k3s.verified],
      customTimeouts: {
        create: "5m",
        delete: "5m",
        update: "5m",
      },
    },
  );

  // The cluster has no CNI until this exists — k3s runs with
  // --flannel-backend=none so Cilium can own networking and the
  // NetworkPolicies in this repo finally mean something.
  //
  // Local pods and ingress must be able to start before a mesh exists.
  const cilium = createCilium(
    provider,
    gatewayConf.k3s.ciliumVersion,
    gw.apiHost,
    [gw.k3s.install],
  );

  // Carries `k3s.version` to nodes Pulumi never installed — a seeded agent has
  // no SSH connection here and would otherwise stay on whatever it was flashed
  // with forever. Gated on the CNI because the controller is an ordinary
  // Deployment and stays Pending without one.
  const upgrades = createK3sUpgrades(provider, gatewayConf.k3s, [cilium]);
  createMeshRouting(provider, upgrades);
  // Mark the gateway first. The remote labels depend on their own sites. The
  // transport DaemonSets select on it, and must come after it or have nowhere to
  // schedule. A patch rather than a Node: k3s owns the object, and this owns
  // one label on it. It fails rather than creating anything when the node is
  // absent, so a node registered under another name is a red deploy instead of
  // transports silently scheduled nowhere. The node name is the server's name,
  // because Hetzner's cloud-init sets the hostname from it and k3s registers
  // under the hostname. patchForce for the reason createExit gives: it puts
  // back a label changed by hand rather than failing on the conflict.
  const transportDeps = [
    new k8s.core.v1.NodePatch(
      "gateway-vpn-entry-label",
      {
        metadata: {
          annotations: { "pulumi.com/patchForce": "true" },
          labels: { [VPN_ENTRY_LABEL]: "true" },
          name: gw.server.name,
        },
      },
      { provider, dependsOn: [gw.k3s.install] },
    ),
  ];
  const entryPlacement: EntryPlacement = {
    label: VPN_ENTRY_LABEL,
    taint: VPN_RESERVED_TAINT,
  };

  // Every resource below takes its namespace from this output rather than the
  // bare string, so Pulumi orders them after it. With a literal there is no
  // edge at all: on a cluster that already had the namespace that was invisible,
  // and on a fresh one it presents as `namespaces "jaritanet" not found` on
  // about forty resources at once.
  const ns = new k8s.core.v1.Namespace(
    NAMESPACE,
    {
      metadata: {
        annotations: { "pulumi.com/managed-by": MANAGED_BY },
        labels: {
          name: NAMESPACE,
          "kubernetes.io/metadata.name": NAMESPACE,
        },
        name: NAMESPACE,
      },
    },
    // Gating the namespace on the CNI gates everything in it, since every
    // resource below now descends from this one. Not because a Namespace needs
    // networking — it does not — but because Pulumi awaits Deployment
    // readiness, and without a CNI every pod stays Pending until its create
    // times out. Racing a one-minute install against a five-minute timeout is
    // a race that is usually won, which is the worst kind.
    { provider, dependsOn: [cilium] },
  );
  const nsName = ns.metadata.name;

  // --- Ingress: Traefik. The cluster runs on the gateway, so xray relays
  // straight to Traefik's hostPort rather than through a tunnel.
  const { traefikRelease } = createIngress(
    provider,
    nsName,
    traefik,
    cloudflare.traefikToken,
    gatewayConf.name,
  );

  createRedirectMiddleware(provider, nsName, traefikRelease);

  const bird = hostnames.netbird;
  const birdZone = bird && zoneFor(zones, bird);
  if (!bird || !birdZone)
    throw new Error("NetBird needs a hostname in a managed DNS zone");
  createServiceRecord(gw.vpsIp, birdZone, bird);
  const netbirdCredentials = NetbirdCredentials.parse(process.env);
  const netbird = createNetbird(
    provider,
    nsName,
    gatewayConf.name,
    bird,
    traefikRelease,
    netbirdCredentials,
  );
  if (backups) {
    if (!telegram)
      throw new Error("Backups report their failures by Telegram: set it up");
    const to = { backups, telegram };
    const backUp = (service: Parameters<typeof createBackup>[2]) =>
      createBackup(provider, nsName, service, to.backups, to.telegram);
    backUp({
      name: "netbird",
      node: gatewayConf.name,
      uid: UID,
      statePath: STATE_PATH,
      env: { STORE_ID: storeId(netbirdCredentials) },
    });
    if (hostnames.koan)
      backUp({
        name: "koan",
        node: MEDIA_NODE,
        uid: 1000,
        statePath: KOAN_STATE,
      });
    if (hostnames.dither)
      backUp({
        name: "dither",
        node: CLOUD_NODE,
        uid: 65532,
        statePath: "/var/lib/dither/state",
      });
    if (hostnames.slsk && hostnames.auth)
      backUp({
        name: "seanced",
        node: MEDIA_NODE,
        uid: 1000,
        statePath: "/var/lib/slsk/data",
      });
    if (hostnames["mcp-gateway"] && hostnames.auth)
      backUp({
        name: "mcp-gateway",
        node: CLOUD_NODE,
        postgres: {
          service: "mcp-gateway-postgres",
          user: "mcpgw",
          secret: "mcp-gateway-secrets",
        },
      });
  }

  // --- The gateway's own transports, in the cluster on the box they front ---
  //
  // All hostNetwork, so xray owns the host's :443 and relays anything that is
  // not a VPN client to 127.0.0.1:8443 — Traefik's hostPort, just above. That
  // loopback only means the host's when the pod shares its netns, which is also
  // what lets unbound answer 127.0.0.1:53 for tunnelled clients and lets entries reach exits via NetBird.
  //
  // All DaemonSets selecting the entry label, so which node carries an entry is
  // a property of the node — see transportDeps for the ordering they need.
  const gatewayKeys: EntryKeys = { node: gatewayConf.name, keyPrefix: "" };
  const entryNodeKeys = (node: { name: string }): EntryKeys => ({
    node: node.name,
    keyPrefix: `${node.name}-`,
  });

  createUnbound(
    provider,
    nsName,
    [gatewayKeys, ...entryNodes.map(entryNodeKeys)],
    entryPlacement,
    transportDeps,
  );

  // The transports' parameters, from their pods. One Xray per entry
  // node, each presenting its own identity.
  const xrayConf = gatewayConf.xray;
  const xray =
    xrayConf &&
    createXray(
      provider,
      nsName,
      [
        { ...gatewayKeys, xray: xrayConf },
        ...entryNodes.map((node) => ({
          ...entryNodeKeys(node),
          xray: node.reality,
        })),
      ],
      users,
      entryPlacement,
      hosts,
      gatewayConf.credentialRotation,
      [...transportDeps, traefikRelease],
    );

  // A reinstalled entry may still have its label. Waiting for its
  // DaemonSets would block the SSH work that brings that entry back online.
  //
  // NetBird's server comes first because the host installs behind this may
  // restart its clients. A restarting client drops its tunnels until it has
  // logged in again; one left alone keeps them while the server is away.
  const ingress = xray
    ? createHostCommand(
        "gateway-ingress-ready",
        {
          connection: gw.connection,
          create: `set -eu
# Probe only the local TLS handoff. ACME and public DNS may not exist yet.
for i in $(seq 1 120); do
  if curl --noproxy '*' -ks --max-time 3 --resolve bootstrap.invalid:443:127.0.0.1 https://bootstrap.invalid/ -o /dev/null; then
    exit 0
  fi
  sleep 2
done
echo "Gateway HTTPS did not answer on loopback" >&2
exit 1`,
        },
        {
          dependsOn: [netbird, ...transportDeps],
          replaceWith: [gw.server],
        },
      )
    : netbird;
  stageNetbird(gatewayConf.name, gw.connection, gw.server, ingress, false);
  if (secrets.tailnetOauthClientSecret)
    createRecoveryAccess(pulumi.secret(secrets.tailnetOauthClientSecret));

  // Entry nodes: boxes at other providers made into cluster nodes over SSH.
  // Each gets a <name>.<zone> A record; its transports, DNS cache and exit are
  // the cluster's DaemonSets, which the labels further down put on it once it
  // has joined.
  const entryHysteria = {
    ports: gatewayConf.hysteria
      ? [gatewayConf.hysteria.port, ...gatewayConf.hysteria.altPorts]
      : [],
    hop: gatewayConf.hysteria?.hop,
  };
  if (entryNodes.length) {
    const join = {
      url: pulumi.interpolate`https://${gw.apiHost}:6443`,
      token: readK3sAgentToken(gw.connection, gw.server, gw.k3s.install),
    };
    for (const node of entryNodes) {
      const { agent } = createEntryNode(node, {
        adminSshKey: ADMIN_SSH_KEY,
        gatewaySshKey: gw.sshKey,
        dependsOn: [ingress],
        hysteria: entryHysteria,
        join,
        k3s: gatewayConf.k3s,
        reservedTaint: VPN_RESERVED_TAINT,
      });
      const zone = zones.find((z) => z.name === node.zone);
      if (zone) {
        createServiceRecord(
          pulumi.output(node.host),
          zone,
          `${node.name}.${node.zone}`,
        );
      }
      let ready: pulumi.Resource = agent;
      if (node.site) {
        const siteZone = zoneFor(zones, node.site.hostname);
        if (!siteZone) {
          throw new Error(`${node.site.hostname} is in no configured zone`);
        }
        const records = siteHostnames(node.site.hostname).map((name) =>
          createServiceRecord(pulumi.output(node.host), siteZone, name),
        );
        ready = createEntrySite(
          provider,
          nsName,
          node.name,
          node.site,
          { acmeEmail: traefik.acmeEmail, reservedTaint: VPN_RESERVED_TAINT },
          [agent, ...records],
        );
      }
      // A new entry starts serving only once its own REALITY destination exists.
      new k8s.core.v1.NodePatch(
        `${node.name}-vpn-entry-label`,
        {
          metadata: {
            annotations: { "pulumi.com/patchForce": "true" },
            labels: { [VPN_ENTRY_LABEL]: "true" },
            name: node.name,
          },
        },
        { provider, dependsOn: [ready] },
      );
    }
  }

  // Egress exit nodes: ss-rust pinned by node name, hostNetwork, dialled at
  // that node's NetBird address by whichever entry the client picked.
  const exits = resolvedExits.map((e) =>
    createExit(provider, nsName, e, VPN_RESERVED_TAINT),
  );

  const realityFor = (
    node: string,
    conf: {
      altPorts: number[];
      autoNames: "all" | "first";
      serverNames: string[];
      xhttpRealityPort?: number;
    },
  ) =>
    xray && {
      altPorts: conf.altPorts,
      autoNames: conf.autoNames,
      xhttpPort: conf.xhttpRealityPort,
      ...xray.clients[node],
      serverNames: conf.serverNames,
    };
  const reality = xrayConf && realityFor(gatewayConf.name, xrayConf);

  // The CDN-fronted entry: a proxied record, so the name resolves to the CDN's
  // edge, and a route on the secret path to the XHTTP inbound. The CDN reaches
  // the origin on :443 like any visitor, with an SNI REALITY does not accept,
  // so it falls through to Traefik. See docs/architecture.md, "CDN-fronted
  // XHTTP".
  const cdn = xrayConf?.xhttp;
  const xhttpPath = cdn && xray?.xhttpPath;
  if (cdn && xhttpPath) {
    if (Object.values(hostnames).includes(cdn.hostname)) {
      throw new Error(
        `xray.xhttp.hostname ${cdn.hostname} is a service's hostname: the CDN must front a name of its own`,
      );
    }
    const zone = zoneFor(zones, cdn.hostname);
    if (!zone) {
      throw new Error(
        `xray.xhttp.hostname ${cdn.hostname} is in no configured zone, so nothing can make it proxied`,
      );
    }
    createServiceRecord(gw.vpsIp, zone, cdn.hostname, true);
    createIngressRoute(
      provider,
      "xray-xhttp",
      cdn.hostname,
      nsName,
      traefikRelease,
      {
        paths: [xhttpPath.apply((p) => `PathPrefix(\`${p}\`)`)],
        // So that the Service's `Local` policy applies; see createXray.
        nativeLB: true,
      },
    );
  }
  const xhttp: SingboxNode["xhttp"] =
    cdn && xhttpPath ? { host: cdn.hostname, path: xhttpPath } : undefined;

  const hysteriaConf = gatewayConf.hysteria;
  const hy =
    hysteriaConf &&
    createHysteria(
      provider,
      nsName,
      hysteriaConf,
      [gatewayKeys, ...entryNodes.map(entryNodeKeys)],
      users,
      entryPlacement,
      hosts,
      gatewayConf.credentialRotation,
      transportDeps,
    );
  const hysteriaFor = (node: string) =>
    hysteriaConf &&
    hy && {
      altPorts: hysteriaConf.altPorts,
      certificate: hy[node].certificate,
      hop: hysteriaConf.hop,
      obfsPassword: hy[node].obfsPassword,
      passwords: hy[node].passwords,
      port: hysteriaConf.port,
      sni: hysteriaConf.sni,
    };
  const hysteria = hysteriaFor(gatewayConf.name);

  // --- Everything that runs in the cluster ---
  // Each service is a call in `createServices` (services.ts) — the web
  // containers, the file services on the box holding the disks, the MCP
  // gateway, and the sing-box profile server. Nothing here selects the
  // gateway: the file services carry no VPN entry label, so a DaemonSet with
  // no matching node schedules nothing rather than landing somewhere it would
  // fight the transports for a host port.
  //
  // The gateway is a sing-box node too: clients connect by IP, and its REALITY
  // decoy is its own reverse-proxied site (unlike the other entries, which use
  // an external one). It leads the list so it heads the entry picker. The entry
  // nodes follow, by IP for the reason edges are, with the keys each one serves
  // and their own server names.
  const singboxNodes: SingboxNode[] = [
    ...(reality && hysteria
      ? [
          {
            name: gatewayConf.name,
            country: gatewayConf.country,
            server: gw.vpsIp,
            hysteria,
            reality,
            xhttp,
          },
        ]
      : []),
    ...entryNodes.flatMap((node) => {
      const nodeReality = realityFor(node.name, node.reality);
      const nodeHysteria = hysteriaFor(node.name);
      return nodeReality && nodeHysteria
        ? [
            {
              name: node.name,
              country: node.country,
              server: node.host,
              hysteria: nodeHysteria,
              reality: nodeReality,
            },
          ]
        : [];
    }),
    ...edgeNodes,
  ];

  const authHostname = hostnames.auth;

  const estate: EstateContext = {
    provider,
    namespace: nsName,
    zones,
    hostnames: hostnames,
    dnsTarget: gw.vpsIp,
    reservedTaint: VPN_RESERVED_TAINT,
    satellites,
    traefik: traefikRelease,
    credentialRotation: gatewayConf.credentialRotation,
    exits,
    singboxNodes,
    users,
    telegram: telegram,
    authHostname,
    slskAccount:
      secrets.slskUsername && secrets.slskPassword
        ? { username: secrets.slskUsername, password: secrets.slskPassword }
        : undefined,
    discogsToken: secrets.discogsToken,
    acoustidClient: secrets.acoustidClient,
    koanApnsKey: secrets.koanApnsKey,
    strava:
      secrets.photowalkerClientId && secrets.photowalkerClientSecret
        ? {
            clientId: secrets.photowalkerClientId,
            clientSecret: secrets.photowalkerClientSecret,
          }
        : undefined,
    ditherBucket,
    koanPictures,
    transmet:
      secrets.transmetPassword && secrets.transmetPullToken
        ? {
            password: secrets.transmetPassword,
            pullToken: secrets.transmetPullToken,
          }
        : undefined,
  };

  const {
    routes: serviceRoutes,
    clients,
    metamuseKey,
  } = createServices(estate);

  // The identity provider, on the hostname Hydra already stands at, claiming
  // the paths it answers. Higher priority than Hydra's bare `Host()` rule, so
  // the specific match wins — everything it does not claim (`/oauth2/*`,
  // `/.well-known/*`, `/userinfo`) still reaches Hydra, which is what keeps the
  // issuer every relying party discovered from changing.
  //
  // No OAuth app means nobody can sign in, and a login screen that cannot
  // authenticate is worse than one that is not there — so it is skipped rather
  // than deployed broken.
  const authRoute: Route[] = [];
  if (authHostname && authConf.github) {
    createAuth(provider, nsName, authConf, {
      hostname: authHostname,
      githubClientId: authConf.github.clientId,
      githubClientSecret: pulumi.secret(authConf.github.clientSecret),
      githubAllowed: authConf.github.allowed.join(","),
      // Hydra is stood up alongside the MCP gateway and reached at a bare
      // service name in the same namespace, so this is derived from that
      // deployment rather than configured twice.
      hydraAdminUrl: "http://mcp-gateway-hydra-admin:4445",
      // Every client any service asked to have registered, each carrying the
      // secret that service was handed. Collected rather than declared: see
      // createServices.
      clients,
      ...(hostnames["mcp-gateway"] && {
        gatewayAudience: `https://${hostnames["mcp-gateway"]}`,
      }),
    });
    // Registration is open to anyone and writes a Hydra client per call, so
    // it has a route of its own carrying a limit the login pages do not need.
    // No redirect: Hydra's bare `Host()` redirect already covers the path.
    const registration = createIngressRoute(
      provider,
      "auth",
      authHostname,
      nsName,
      traefikRelease,
      {
        name: "auth-register",
        paths: [registrationRoute],
        priority: 100,
        middlewares: [
          createRegistrationLimit(provider, nsName, traefikRelease),
        ],
        redirect: false,
      },
    );
    authRoute.push({
      service: "auth",
      hostname: authHostname,
      paths: authProviderPaths(),
      priority: 100,
      // Created first, so the update that drops `/register` from this route
      // never leaves the path with Hydra.
      dependsOn: [registration],
    });
  }

  // One pass over every route the stack has, because `auth` shares Hydra's
  // hostname: the A record is made once and both IngressRoutes are made.
  const services = publishRoutes(estate, [...serviceRoutes, ...authRoute]);

  return {
    namespace: NAMESPACE,
    services,
    vpsIp: gw.vpsIp,
    // So the cluster can be reached with kubectl without SSHing in first:
    //   pulumi stack output kubeconfig --show-secrets > ~/.kube/jaritanet
    // Secret, because it is full cluster admin.
    kubeconfig: gw.k3s.kubeconfig,
    // What kōan's apps are given with metamuse's address, in their settings:
    //   pulumi stack output metamuseKey --show-secrets
    metamuseKey,
    // What restic on the Mac signs in to R2 with. The id is half of the credential.
    agentBackupBucket: agentBackups.bucket,
    agentBackupEndpoint: agentBackups.endpoint,
    agentBackupAccessKeyId: pulumi.secret(agentBackups.accessKeyId),
    agentBackupSecretAccessKey: agentBackups.secretAccessKey,
    // Per-user credentials and share URLs are delivered as individual sing-box
    // profiles (see createProfileServer), so only the shared, non-secret
    // REALITY params are surfaced as stack outputs.
    ...(reality && {
      xrayPublicKey: reality.publicKey,
      xrayServerNames: reality.serverNames,
      xrayShortId: reality.shortId,
    }),
  };
}
