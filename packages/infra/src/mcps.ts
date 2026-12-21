import type { McpSchema } from "@radiosilence/mcp-gateway-pulumi";
import type * as z from "zod";

/**
 * The MCP servers this gateway fronts.
 *
 * Each entry is both a backend pod and its row in the registry the gateway
 * boots from (`MCP_REGISTRY`) — declared once, since a registry naming a pod
 * that does not exist is just a 502. The in-cluster URL joining the two is
 * derived, so nothing here says where an MCP lives.
 *
 * Images are pinned to release tags, not `:main`. A floating tag with the
 * default pull policy leaves a running pod on whatever it first pulled, so the
 * backends would silently drift from the gateway they serve.
 */
/**
 * The backends' images.
 *
 * Apart from the registry below so each is a single tracked line: the updater
 * matches a key in an exported `VERSIONS`, and four entries all called `image`
 * inside a list are not addressable that way.
 *
 * Rewritten in place by the version updater; see `.github/tracked-versions.yml`.
 */
export const VERSIONS = {
  caldav: "ghcr.io/radiosilence/caldav-cli:v0.7.3",
  fastmail: "ghcr.io/radiosilence/fastmail-cli:v3.11.1",
  folk: "ghcr.io/radiosilence/mainlynorfolk-mcp:v1.1.8",
  tfl: "ghcr.io/radiosilence/tfl-mcp:v1.3.11",
  spoons: "ghcr.io/radiosilence/spoons-mcp:v0.6.4",
} as const;

export const MCPS: z.input<typeof McpSchema>[] = [
  {
    id: "fastmail",
    name: "Fastmail",
    image: VERSIONS.fastmail,
    args: ["mcp", "--http", "0.0.0.0:8080", "--graphql"],
    port: 8080,
    path: "/mcp",
    graphqlPath: "/graphql",
    keyHelpUrl: "https://app.fastmail.com/settings/security/tokens",
    // Mail runs on the API token; contacts go over CardDAV, which is a separate
    // protocol that rejects API tokens — hence three values rather than one.
    // The CardDAV pair is optional: without it mail works and contact search
    // does not, which the backend reports up front as
    // `session { carddavConfigured }` rather than failing a query halfway
    // through one. `token` keeps the id the credentialHeader shorthand
    // normalised to, so stored credentials survive the change.
    fields: [
      {
        id: "token",
        label: "API token",
        header: "X-Fastmail-Token",
        hint: "fmu1-…",
      },
      {
        id: "username",
        label: "Username (contacts only)",
        header: "X-Fastmail-Username",
        secret: false,
        required: false,
        hint: "you@fastmail.com",
      },
      // An app password, not the API token above: CardDAV won't take one.
      {
        id: "app_password",
        label: "App password (contacts only)",
        header: "X-Fastmail-App-Password",
        required: false,
        hint: "Blank = mail works, contact search doesn't",
      },
    ],
    // Re-runs the handshake rather than reading a cached client, so a revoked
    // token is caught rather than reported as fine. Only a 401 is a verdict on
    // the credential; rate limits and outages are UNREACHABLE.
    verify: {
      query: "{ session { status } }",
      path: "session.status",
      ok: "CONNECTED",
      rejected: "INVALID_CREDENTIALS",
    },
  },
  // CalDAV needs three values rather than one token, and serves plain GraphQL
  // beside /mcp so the dashboard can list an account's calendars in one request
  // instead of an MCP session handshake.
  {
    id: "caldav",
    name: "Calendar (CalDAV)",
    image: VERSIONS.caldav,
    args: ["mcp", "--http", "0.0.0.0:8080", "--graphql"],
    port: 8080,
    path: "/mcp",
    graphqlPath: "/graphql",
    keyHelpUrl: "https://appleid.apple.com",
    // A cheap PROPFIND for the principal — never touches the calendar list.
    verify: {
      query: "{ viewer { status } }",
      path: "viewer.status",
      ok: "CONNECTED",
      rejected: "INVALID_CREDENTIALS",
    },
    fields: [
      {
        id: "username",
        label: "Apple ID / username",
        header: "X-CalDAV-Username",
        secret: false,
        hint: "you@icloud.com",
      },
      {
        id: "password",
        label: "App-specific password",
        header: "X-CalDAV-Password",
        secret: true,
        hint: "abcd-efgh-ijkl-mnop",
      },
      {
        id: "url",
        label: "CalDAV server",
        header: "X-CalDAV-Url",
        secret: false,
        default: "https://caldav.icloud.com",
        required: false,
      },
      {
        id: "calendar",
        label: "Default calendar for new events",
        header: "X-CalDAV-Calendar",
        secret: false,
        required: false,
        hint: "Blank = whichever calendar your calendar app uses",
        // Keyed by id, not display name: two calendars can share a name (this
        // account has two "Family"), so a name is ambiguous — and the value is
        // what rides X-CalDAV-Calendar into every write. supportsEvents marks
        // the task-only collections nothing can land in.
        optionsQuery:
          "{ options: calendars(first: 100) { nodes { value: id label: name disabled: readOnly isDefault supportsEvents } } }",
        syncMutation:
          "mutation($value: String!) { setDefaultCalendar(id: $value) { success error } }",
      },
    ],
  },
  // The English folk archive. The first backend needing no credentials at all:
  // mainlynorfolk.info is a public website, so there is nothing to authenticate
  // to and nothing to store. `noAuth: true` says so explicitly — an omitted
  // credential block is a schema error, not a licence to front an MCP
  // unauthenticated.
  {
    id: "folk",
    name: "Folk (Mainly Norfolk)",
    image: VERSIONS.folk,
    args: ["--http", "0.0.0.0:8080", "--graphql"],
    port: 8080,
    path: "/mcp",
    graphqlPath: "/graphql",
    noAuth: true,
  },
  // Deployed beside the gateway rather than by it, since kōan asks it too
  // (`services.ts`). It holds only public data and takes no credentials.
  {
    id: "metamuse",
    name: "Metamuse (music metadata)",
    url: "http://metamuse-service",
    path: "/mcp",
    graphqlPath: "/graphql",
    noAuth: true,
  },
  // TfL needs no key at all — anonymous callers get 50 requests/minute, which
  // is the same data, not a degraded tier. A key raises that to 500, so the
  // field is offered and optional: the proxy treats a missing credential as
  // fine and the backend simply runs anonymously, which means this works the
  // moment someone logs in.
  {
    id: "tfl",
    name: "TfL (London transport)",
    image: VERSIONS.tfl,
    args: ["--http", "0.0.0.0:8080", "--graphql"],
    port: 8080,
    path: "/mcp",
    graphqlPath: "/graphql",
    keyHelpUrl: "https://api-portal.tfl.gov.uk/profile",
    fields: [
      {
        id: "app_key",
        label: "TfL app key (optional — raises the rate limit)",
        header: "X-Tfl-App-Key",
        secret: true,
        required: false,
        hint: "32 hex characters",
      },
    ],
  },
  // Wetherspoon's order-and-pay: find a pub, read its menu, order to a table.
  // Orders are placed as a guest, so there is no account to log in to; the one
  // field is where the receipt goes. Paying returns a link to the card payment
  // page, which the user opens and approves in their banking app, so no card
  // details pass through the gateway. Quotes live in the pod and are lost on a
  // restart, which is safe: a quote that no longer exists can't be paid.
  {
    id: "spoons",
    name: "Wetherspoon's",
    image: VERSIONS.spoons,
    args: ["mcp", "--http", "0.0.0.0:8080", "--state", "/state"],
    port: 8080,
    path: "/mcp",
    fields: [
      {
        id: "email",
        label: "Email for receipts",
        header: "X-Spoons-Email",
        secret: false,
        autocomplete: "email",
        hint: "you@example.com",
      },
      // Optional: with all four, pay enters the card on the payment page
      // itself; without them it hands out the page. Wetherspoon's stores no
      // cards, so this is the only way to order without typing one.
      {
        id: "card-number",
        label: "Card number",
        header: "X-Spoons-Card-Number",
        secret: true,
        autocomplete: "cc-number",
        required: false,
      },
      {
        id: "card-expiry",
        label: "Card expiry",
        header: "X-Spoons-Card-Expiry",
        secret: false,
        autocomplete: "cc-exp",
        required: false,
        hint: "MM/YY",
      },
      {
        id: "card-cvc",
        label: "Card CVC",
        header: "X-Spoons-Card-CVC",
        secret: true,
        autocomplete: "cc-csc",
        required: false,
      },
      {
        id: "card-name",
        label: "Name on card",
        header: "X-Spoons-Card-Name",
        secret: false,
        autocomplete: "cc-name",
        required: false,
      },
    ],
  },
  // The Soulseek client. Deployed by its own chart in services.ts rather than
  // here: it has to run on the node holding the music library, mount it and
  // publish a peer port there, none of which a generic backend gets. So it is
  // registered by URL, and its chart's NetworkPolicy admits the gateway.
  //
  // No auth: it logs in with the account in stack secrets, so there is nothing
  // for a user to enter. `verify` runs without credentials and reports whether
  // that account is signed in.
  {
    id: "slsk",
    name: "Soulseek",
    url: "http://slsk-internal:8081",
    path: "/mcp",
    graphqlPath: "/graphql",
    noAuth: true,
    verify: {
      query: "{ status { state } }",
      path: "status.state",
      ok: "CONNECTED",
      rejected: "INVALID_CREDENTIALS",
    },
  },
];
