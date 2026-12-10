# ip

Answers `GET /` with the caller's address, and where that address is, as JSON.
Served at [ip.blit.cc](https://ip.blit.cc), over HTTPS only: plain HTTP is
redirected, as everywhere in the estate, because port 80 reaches Traefik without
the PROXY header that carries the client's address.

```console
$ curl https://ip.blit.cc
{
  "ip": "81.2.69.160",
  "version": 4,
  "city": "London",
  "region": "England",
  "country": {
    "code": "GB",
    "name": "United Kingdom",
    "flag": "🇬🇧"
  },
  "continent": {
    "code": "EU",
    "name": "Europe"
  },
  "location": {
    "latitude": 51.5143,
    "longitude": -0.0912244
  },
  "network": {
    "asn": 20712,
    "organization": "Andrews & Arnold Ltd"
  },
  "source": "DB-IP Lite 2026-12 (CC BY 4.0), https://db-ip.com"
}
```

Every key is always present. A field the databases do not know is null, so is
every place field for a private address, and so is `source` until the first
month's databases have arrived. `location` is the centre of the city the
address resolves to, not the caller.

## Behaviour

| Request                 | Response                                    |
| ----------------------- | ------------------------------------------- |
| `GET`/`HEAD /`          | the answer above                            |
| `GET /healthz`          | `ok`, not logged                            |
| anything else           | 404, or 405 for methods other than GET/HEAD |

Every response is `no-store`, since the answer is the caller's own, and carries
`Access-Control-Allow-Origin: *`, so a page can ask a visitor's browser to fetch
it.

## The address

The address is `X-Real-Ip`, which Traefik writes from the PROXY header Xray
relays each connection with, replacing any a client sent. It is the caller's
only because nothing but Traefik can reach the pod; the chart's NetworkPolicy is
what holds that. Without the header the peer address is used, which is what a
local run sees. An IPv4-mapped IPv6 address is reported as IPv4.

Nothing logs an address: each request logs its method and status, and the
probe path nothing.

## Geolocation

[DB-IP](https://db-ip.com)'s free IP to City Lite and IP to ASN Lite databases,
under CC BY 4.0, which is why the answer names them. Not MaxMind's GeoLite2,
which needs an account and a licence key to download.

The process downloads them itself, from `download.db-ip.com`, rather than
having them baked into the image: DB-IP publishes a new month on the 1st, and
the image only rebuilds when this source changes. At start it takes this
month's, or last month's while this month's is not out; it checks every six
hours while current, hourly while stale, and every five minutes while it holds
nothing. A failure keeps what it holds, and an address is answered with or
without a place. The two files take about 130MB of memory, twice that while a
new month is swapped in.

## Config

- `PORT`: default 8080.
- `DBIP_BASE`: where the files are fetched from, default
  `https://download.db-ip.com/free`. For running against a local copy.

## Releasing

Bump `version` in `Cargo.toml`. CI sees a version with no matching release,
publishes the image as `ghcr.io/radiosilence/jaritanet-ip`, cuts `ip-v<version>`,
and the version updater moves the pin in `deploy/pulumi/src/versions.ts` once
the image is there.
