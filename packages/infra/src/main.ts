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
  createTailnetRoutes,
  createTailnetRule,
  POD_CIDR,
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
  deriveExitPort,
  type EntryPlacement,
  parseVpnUsers,
  type SingboxNode,
  siteHostnames,
  type VpnUser,
  VPN_VERSIONS,
} from "@jaritanet/vpn";
import * as command from "@pulumi/command";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { warnUnlessCleanMain } from "./checkout.ts";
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
  netbirdHosts,
  MANAGED_BY,
  NAMESPACE,
  pagesSites,
  tailnet,
  telegram,
  traefik,
  VPN_ENTRY_LABEL,
  VPN_RESERVED_TAINT,
  zones as zoneConfs,
} from "./stack.ts";
import { createEdge, EDGE_TAILNET_TAG } from "./edge.ts";
import { createEntryNode } from "./entry-node.ts";
import { stageNetbird } from "./netbird-host.ts";
import { createNetbird, NetbirdCredentials } from "./netbird.ts";
import { createGateway } from "./gateway.ts";
import type { Route } from "@jaritanet/k8s";
import {
  createServices,
  type EstateContext,
  publishRoutes,
  zoneFor,
} from "./services.ts";
import { createTailnetPolicy } from "./tailnet-policy.ts";

export default async function () {
  warnUnlessCleanMain();
  const zones = resolveZones(zoneConfs, cloudflare.accountId);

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
  // Exits are reached over the tailnet, and every entry's membership is gated on
  // this key (see createEdge). Without it the profile still offers every
  // entry × exit pair and not one of them can connect, so this is a red preview
  // rather than an exit axis that is present and dead.
  if (resolvedExits.length && !tailnet.authKey) {
    throw new Error(
      "exits need `tailnet.authKey`: an entry with no tailnet cannot reach one",
    );
  }

  const tailnetApi = tailnet.oauth && {
    clientId: tailnet.oauth.clientId,
    clientSecret: pulumi.secret(tailnet.oauth.clientSecret),
  };

  // The gateway is unconditional: it is the box that provides the cluster, and
  // its token is a required secret.
  const gw = createGateway(gatewayConf, {
    adminSshKey: ADMIN_SSH_KEY,
    clusterName: NAMESPACE,
    proToken: secrets.ubuntuProToken,
    magicdnsSuffix: tailnet.magicdnsSuffix,
    tailnetAuthKey: tailnet.authKey,
    tailnetApi,
  });

  // Edge boxes — pure VPN nodes. Each gets a <name>.<zone> A record and a
  // picker entry. Tailnet relay only when `tailnet.authKey` is present.
  const edgeAuthKey = tailnet.authKey
    ? pulumi.secret(tailnet.authKey)
    : undefined;
  for (const edge of edges) {
    const e = createEdge(
      edge,
      users,
      edgeAuthKey,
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
  // A changed kubeconfig replaces this provider and every resource created
  // through it, so what the value is allowed to depend on is load-bearing:
  // @jaritanet/hetzner reads it off the box keyed on the server, not on the
  // installer that happens to run alongside it.
  const kubeconfig = gw.k3s.kubeconfig;

  const provider = new k8s.Provider(
    "provider",
    { kubeconfig, namespace: NAMESPACE },
    {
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
  createK3sUpgrades(provider, gatewayConf.k3s, [cilium]);
  // The pod network rides the tailnet between nodes, and Cilium's packet
  // marks collide with tailscaled's routing rules — see createTailnetRule.
  const address = gatewayConf.k3s.gatewayAddress;
  createTailnetRule(provider, address?.ip, [cilium]);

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
    cloudflare.apiToken,
    gatewayConf.name,
  );

  createRedirectMiddleware(provider, nsName, traefikRelease);

  const bird = hostnames.netbird;
  const birdZone = bird && zoneFor(zones, bird);
  if (!bird || !birdZone)
    throw new Error("NetBird needs a hostname in a managed DNS zone");
  createServiceRecord(gw.vpsIp, birdZone, bird);

  // Cloudflare also resolves these private mesh addresses for clients with
  // NetBird DNS disabled. Keep them unproxied and update on peer replacement.
  const meshZone = zoneFor(zones, "nb.blit.cc");
  if (!meshZone) throw new Error("Missing Cloudflare zone for NetBird DNS");
  for (const [name, ip] of Object.entries({
    sympathy: "10.91.5.143",
    kratt: "10.91.10.115",
    lady: "10.91.195.101",
  })) {
    createServiceRecord(pulumi.output(ip), meshZone, `${name}.nb.blit.cc`);
  }
  const netbirdOwnerLogin = createNetbird(
    provider,
    nsName,
    gatewayConf.name,
    bird,
    traefikRelease,
    NetbirdCredentials.parse(process.env),
  );

  // --- The gateway's own transports, in the cluster on the box they front ---
  //
  // All hostNetwork, so xray owns the host's :443 and relays anything that is
  // not a VPN client to 127.0.0.1:8443 — Traefik's hostPort, just above. That
  // loopback only means the host's when the pod shares its netns, which is also
  // what lets unbound answer 127.0.0.1:53 for tunnelled clients and tailscale0
  // exist where the other two dial 100.x.
  //
  // All DaemonSets selecting the entry label, so which node carries an entry is
  // a property of the node — see transportDeps for the ordering they need.
  createUnbound(provider, nsName, entryPlacement, transportDeps);

  // The transports' parameters, from their pods. One Xray for every entry
  // node, each presenting its own identity with the shared credentials.
  const xrayConf = gatewayConf.xray;
  const xray =
    xrayConf &&
    createXray(
      provider,
      nsName,
      [
        { node: gatewayConf.name, xray: xrayConf },
        ...entryNodes.map((node) => ({ node: node.name, xray: node.reality })),
      ],
      users,
      entryPlacement,
      gatewayConf.credentialRotation,
      [...transportDeps, traefikRelease],
    );

  // A reinstalled entry may still have its label. Waiting for the shared
  // DaemonSet would block the SSH work that brings that entry back online.
  const ingress = xray
    ? new command.remote.Command(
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
          dependsOn: [traefikRelease, ...transportDeps],
          replaceWith: [gw.server],
        },
      )
    : traefikRelease;
  const tailscale = gw.enrolAfterIngress(ingress);
  if (netbirdHosts.has(gatewayConf.name))
    stageNetbird(gatewayConf.name, gw.connection, gw.server, ingress);

  // Tailnet policy as code — only once an OAuth client exists, so this is a
  // no-op until the secrets are set (and even then the provider refuses to
  // touch a policy nobody has imported).
  const tailnetPolicy =
    tailnet.oauth && tailnet.name
      ? createTailnetPolicy({
          clientId: pulumi.secret(tailnet.oauth.clientId),
          clientSecret: pulumi.secret(tailnet.oauth.clientSecret),
          tailnet: tailnet.name,
          dependsOn: address?.mode === "active" ? [ingress] : [],
          // Exits are the nodes the cluster's dataplane has to reach, and their
          // tailnet address is already the one Cilium uses.
          gatewayIp: address?.ip,
          clusterPeers: exitConfs.map((exit) => exit.server),
          owners: tailnet.tagOwners,
          // Every cluster node advertises its podCIDR. Seeded nodes join under
          // the gateway's tag, so that one tag covers them all.
          podNetwork: gatewayConf.tailnet && {
            cidr: POD_CIDR,
            routers: [gatewayConf.tailnet.tag],
          },
          tags: [
            ...(gatewayConf.tailnet ? [gatewayConf.tailnet.tag] : []),
            ...(edges.length ? [EDGE_TAILNET_TAG] : []),
            ...tailnet.extraTags,
          ],
        })
      : undefined;

  createTailnetRoutes(
    provider,
    VPN_VERSIONS.tailscale,
    address && { name: gatewayConf.name, ip: address.ip },
    [
      ...(tailnetPolicy ? [tailnetPolicy] : []),
      ...(tailscale ? [tailscale] : []),
    ],
  );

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
    // The node's address is its tailnet address, and the pod network rides the
    // tailnet under the gateway's tag, so a node joins only with both.
    if (!tailnet.authKey || !gatewayConf.tailnet) {
      throw new Error(
        "entry nodes join the cluster over the tailnet: they need `tailnet.authKey` and the gateway's `tailnet`",
      );
    }
    const join = {
      url: pulumi.interpolate`https://${gw.apiHost}:6443`,
      token: readK3sAgentToken(gw.connection, gw.server, gw.k3s.install),
    };
    for (const node of entryNodes) {
      const { agent, server, connection } = createEntryNode(node, {
        adminSshKey: ADMIN_SSH_KEY,
        authKey: pulumi.secret(tailnet.authKey),
        gatewaySshKey: gw.sshKey,
        dependsOn: [ingress],
        hysteria: entryHysteria,
        join,
        k3s: gatewayConf.k3s,
        reservedTaint: VPN_RESERVED_TAINT,
        tailnetApi,
        tailnetTag: gatewayConf.tailnet.tag,
      });
      if (netbirdHosts.has(node.name))
        stageNetbird(node.name, connection, server, agent);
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

  // Egress exit nodes: ss-rust pinned by node label, hostNetwork, dialled at
  // that node's tailnet address by whichever entry the client picked.
  const exits = resolvedExits.map((e) =>
    createExit(provider, nsName, e, VPN_RESERVED_TAINT),
  );

  const realityFor = (conf: {
    altPorts: number[];
    autoNames: "all" | "first";
    serverNames: string[];
    xhttpRealityPort?: number;
  }) =>
    xray && {
      altPorts: conf.altPorts,
      autoNames: conf.autoNames,
      xhttpPort: conf.xhttpRealityPort,
      publicKey: xray.publicKey,
      serverNames: conf.serverNames,
      shortId: xray.shortId,
      uuids: xray.uuids,
    };
  const reality = xrayConf && realityFor(xrayConf);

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
        // Only the gateway's Xray listens on the XHTTP port; see the Service
        // in createXray.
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
      users,
      entryPlacement,
      gatewayConf.credentialRotation,
      transportDeps,
    );
  const hysteria: SingboxNode["hysteria"] | undefined = hysteriaConf &&
    hy && {
      altPorts: hysteriaConf.altPorts,
      certificate: hy.certificate,
      hop: hysteriaConf.hop,
      obfsPassword: hy.obfsPassword,
      passwords: hy.passwords,
      port: hysteriaConf.port,
      sni: hysteriaConf.sni,
    };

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
  // nodes follow, by IP for the reason edges are, with the shared hy2 and
  // REALITY credentials and their own server names.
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
      const nodeReality = realityFor(node.reality);
      return nodeReality && hysteria
        ? [
            {
              name: node.name,
              country: node.country,
              server: node.host,
              hysteria,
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
    traefik: traefikRelease,
    credentialRotation: gatewayConf.credentialRotation,
    exits,
    magicdnsSuffix: tailnet.magicdnsSuffix,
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
    transmet:
      secrets.transmetPassword && secrets.transmetPullToken
        ? {
            password: secrets.transmetPassword,
            pullToken: secrets.transmetPullToken,
          }
        : undefined,
  };

  const { routes: serviceRoutes, clients } = createServices(estate);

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
    netbirdOwnerLogin,
    vpsIp: gw.vpsIp,
    // So the cluster can be reached with kubectl without SSHing in first:
    //   pulumi stack output kubeconfig --show-secrets > ~/.kube/jaritanet
    // Secret, because it is full cluster admin.
    kubeconfig: gw.k3s.kubeconfig,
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
