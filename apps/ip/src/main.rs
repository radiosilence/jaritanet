//! Answers `GET /` with the caller's address, and where that address is, as
//! JSON.
//!
//! The address is the one Traefik writes into `X-Real-Ip`: Xray relays every
//! non-VPN connection to Traefik with a PROXY header carrying the real client,
//! and Traefik replaces whatever `X-Real-Ip` a client sent with that. Only
//! Traefik may reach this pod (the chart's NetworkPolicy), so nothing else can
//! write the header. Without it — run locally — the peer address is used.
//!
//! Nothing here logs an address: the service exists to tell people theirs, not
//! to keep a list.

mod geo;

use axum::Router;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use geo::{Databases, FetchError, Month, Network, Place};
use serde::Serialize;
use std::env;
use std::net::{IpAddr, SocketAddr};
use std::process;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::signal::unix::{Signal, SignalKind, signal};

const DBIP: &str = "https://download.db-ip.com/free";

/// The databases currently served from, swapped whole when a month is fetched.
/// None until the first fetch succeeds; addresses are answered without a
/// place meanwhile rather than not at all.
type Held = Arc<RwLock<Option<Arc<Databases>>>>;

#[derive(Serialize)]
struct Answer<'a> {
    ip: IpAddr,
    version: u8,
    #[serde(flatten)]
    place: Place<'a>,
    network: Option<Network<'a>>,
    /// Which databases answered, which CC BY requires be credited, and how old
    /// they are. Null when none are loaded yet.
    source: Option<String>,
}

fn build_app(held: Held) -> Router {
    Router::new()
        .route("/", get(answer))
        .route("/healthz", get(|| async { "ok\n" }))
        .fallback(|| async { StatusCode::NOT_FOUND })
        .layer(middleware::from_fn(headers_and_log))
        .with_state(held)
}

async fn answer(
    State(held): State<Held>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let ip = client_address(&headers, peer);
    let dbs = held.read().map_or(None, |guard| guard.clone());
    let (place, network) = dbs.as_deref().map(|db| db.locate(ip)).unwrap_or_default();
    let answer = Answer {
        ip,
        version: if ip.is_ipv4() { 4 } else { 6 },
        place,
        network,
        source: dbs
            .as_deref()
            .map(|db| format!("DB-IP Lite {} (CC BY 4.0), https://db-ip.com", db.month)),
    };
    // Pretty, because the client this is most often asked by is curl in a
    // terminal; the newline so the prompt does not land on the closing brace.
    let mut body = serde_json::to_vec_pretty(&answer).unwrap_or_default();
    body.push(b'\n');
    (
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        )],
        body,
    )
        .into_response()
}

/// `X-Real-Ip` when it parses, else the peer. Canonical, so an IPv4 client
/// reaching a dual-stack socket is reported as `1.2.3.4`, not `::ffff:1.2.3.4`.
fn client_address(headers: &HeaderMap, peer: SocketAddr) -> IpAddr {
    headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<IpAddr>().ok())
        .unwrap_or(peer.ip())
        .to_canonical()
}

/// Headers every response carries, and one log line each, method and status
/// and never the caller. Not for the probe path: kubelet asks it every ten
/// seconds, and a line for each would bury the requests that matter.
async fn headers_and_log(request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let probe = request.uri().path() == "/healthz";
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    // The answer is the caller's own: a shared cache would hand one person's
    // address to the next.
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    // Any page may ask a visitor's browser where it is; it learns nothing it
    // could not by asking the browser to fetch this itself.
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    if !probe {
        println!("{method} {}", response.status().as_u16());
    }
    response
}

/// Keeps `held` on the current month's databases for as long as the process
/// runs.
///
/// DB-IP publishes a month some hours into its 1st, so at start-up last
/// month's are taken when this month's are not out. After that, a month is
/// fetched once and kept: checked every six hours while current, hourly while
/// stale, and every five minutes while nothing is held. A failure keeps what
/// is held; the service never stops answering because DB-IP is down.
async fn keep_current(held: Held, agent: ureq::Agent, base: String) {
    loop {
        let now = Month::now();
        let have = month_of(&held);
        if have != Some(now) {
            let mut months = vec![now];
            if have.is_none() {
                months.push(now.previous());
            }
            for month in months {
                let (agent, base) = (agent.clone(), base.clone());
                let fetched =
                    tokio::task::spawn_blocking(move || Databases::fetch(&agent, &base, month))
                        .await
                        .unwrap_or_else(|e| Err(FetchError::Failed(e.to_string())));
                match fetched {
                    Ok(db) => {
                        println!("serving DB-IP Lite {month}");
                        if let Ok(mut guard) = held.write() {
                            *guard = Some(Arc::new(db));
                        }
                        break;
                    }
                    Err(e) => println!("DB-IP Lite {month}: {e}"),
                }
            }
        }
        let wait = match month_of(&held) {
            Some(m) if m == Month::now() => 6 * 3600,
            Some(_) => 3600,
            None => 300,
        };
        tokio::time::sleep(Duration::from_secs(wait)).await;
    }
}

fn month_of(held: &Held) -> Option<Month> {
    held.read().ok()?.as_ref().map(|db| db.month)
}

/// The HTTPS client for DB-IP: rustls with webpki's roots compiled in, since a
/// scratch image has no certificate store.
///
/// On ring rather than ureq's default aws-lc-rs, which needs CMake and a C
/// toolchain to build for musl. rustls deprecates ring's provider for lacking
/// post-quantum key exchange, which protects a download of a public file from
/// nothing anyone is recording.
#[allow(deprecated)]
fn agent() -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::Rustls)
        .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .build();
    ureq::Agent::config_builder()
        .tls_config(tls)
        .timeout_global(Some(Duration::from_secs(600)))
        .build()
        .into()
}

/// How long the listener stays open after SIGTERM, so Traefik stops routing
/// here before the socket closes; serve-from-env explains the window.
const DRAIN: Duration = Duration::from_secs(5);

async fn shutdown_signal(mut term: Signal) {
    tokio::select! {
        _ = term.recv() => {
            println!("SIGTERM, draining for {DRAIN:?}");
            tokio::time::sleep(DRAIN).await;
        }
        _ = tokio::signal::ctrl_c() => {}
    }
    println!("shutting down");
}

#[tokio::main]
async fn main() {
    if let Err(e) = run().await {
        eprintln!("ip: {e}");
        process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let port: u16 = match env::var("PORT") {
        Ok(p) => p.parse().map_err(|_| format!("PORT is not a port: {p}"))?,
        Err(_) => 8080,
    };
    let base = env::var("DBIP_BASE").unwrap_or_else(|_| DBIP.into());

    let term = signal(SignalKind::terminate())
        .map_err(|e| format!("cannot install a SIGTERM handler: {e}"))?;
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port))
        .await
        .map_err(|e| format!("cannot bind :{port}: {e}"))?;
    println!("listening on :{port}");

    let held: Held = Arc::default();
    tokio::spawn(keep_current(held.clone(), agent(), base));

    axum::serve(
        listener,
        build_app(held).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal(term))
    .await
    .map_err(|e| format!("serve failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};

    const CITY: &[u8] = include_bytes!("../testdata/GeoIP2-City-Test.mmdb");
    const ASN: &[u8] = include_bytes!("../testdata/GeoLite2-ASN-Test.mmdb");

    /// Any month: the server reports whichever it holds.
    fn month() -> Month {
        Month::now()
    }

    fn loaded() -> Held {
        loaded_for(month())
    }

    fn loaded_for(month: Month) -> Held {
        let db = Databases::from_bytes(month, CITY.to_vec(), ASN.to_vec()).expect("fixtures");
        Arc::new(RwLock::new(Some(Arc::new(db))))
    }

    async fn spawn(held: Held) -> u16 {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let app = build_app(held).into_make_service_with_connect_info::<SocketAddr>();
        tokio::spawn(async move { axum::serve(listener, app).await });
        port
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn answers_with_the_forwarded_address_and_its_place() {
        // One reading, so a run across midnight at a month's end cannot
        // load one month and expect the next.
        let held_month = month();
        let port = spawn(loaded_for(held_month)).await;
        let (head, body) = request(port, "GET / HTTP/1.1", &["X-Real-Ip: 81.2.69.142"]);
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert!(
            head.contains("content-type: application/json; charset=utf-8"),
            "{head}"
        );
        assert!(head.contains("cache-control: no-store"), "{head}");
        assert!(head.contains("access-control-allow-origin: *"), "{head}");

        let json: serde_json::Value = serde_json::from_str(&body).expect("json");
        assert_eq!(json["ip"], "81.2.69.142");
        assert_eq!(json["version"], 4);
        assert_eq!(json["city"], "London");
        assert_eq!(json["country"]["code"], "GB");
        assert_eq!(json["country"]["flag"], "🇬🇧");
        assert_eq!(
            json["source"],
            format!("DB-IP Lite {held_month} (CC BY 4.0), https://db-ip.com")
        );
        assert!(body.ends_with("}\n"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn falls_back_to_the_peer_and_keeps_its_shape() {
        let port = spawn(loaded()).await;
        for extra in [&[][..], &["X-Real-Ip: not an address"]] {
            let (_, body) = request(port, "GET / HTTP/1.1", extra);
            let json: serde_json::Value = serde_json::from_str(&body).expect("json");
            assert_eq!(json["ip"], "127.0.0.1");
            // Unknown to the databases: every key present, every value null.
            for key in [
                "city",
                "region",
                "country",
                "continent",
                "location",
                "network",
            ] {
                assert!(json[key].is_null(), "{key}: {body}");
            }
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn answers_before_any_database_is_held() {
        let port = spawn(Arc::default()).await;
        let (head, body) = request(port, "GET / HTTP/1.1", &["X-Real-Ip: 2001:db8::1"]);
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        let json: serde_json::Value = serde_json::from_str(&body).expect("json");
        assert_eq!(json["ip"], "2001:db8::1");
        assert_eq!(json["version"], 6);
        assert!(json["source"].is_null());
    }

    #[test]
    fn mapped_addresses_are_reported_as_ipv4() {
        let peer: SocketAddr = "[::ffff:192.0.2.1]:1".parse().unwrap();
        assert_eq!(
            client_address(&HeaderMap::new(), peer).to_string(),
            "192.0.2.1"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn serves_nothing_else() {
        let port = spawn(loaded()).await;
        let (head, body) = request(port, "GET /healthz HTTP/1.1", &[]);
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert_eq!(body, "ok\n");

        let (head, _) = request(port, "GET /nope HTTP/1.1", &[]);
        assert!(head.starts_with("HTTP/1.1 404"), "{head}");
        assert!(head.contains("cache-control: no-store"), "{head}");

        let (head, _) = request(port, "POST / HTTP/1.1", &["Content-Length: 0"]);
        assert!(head.starts_with("HTTP/1.1 405"), "{head}");

        let (head, body) = request(port, "HEAD / HTTP/1.1", &[]);
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert_eq!(body, "");
    }

    /// The download path end to end against a stand-in for DB-IP that has
    /// published one month: gzip inflated, readers opened, a 404 told apart.
    #[test]
    fn fetches_a_published_month_and_knows_an_unpublished_one() {
        let published = month();
        let server = TcpListener::bind("127.0.0.1:0").expect("bind");
        let base = format!("http://{}", server.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in server.incoming().flatten() {
                serve_file(stream, published);
            }
        });

        // No proxy: the stand-in is on loopback, whatever the environment says.
        let agent: ureq::Agent = ureq::Agent::config_builder().proxy(None).build().into();
        let db = Databases::fetch(&agent, &base, published).expect("fetches");
        let (place, network) = db.locate("81.2.69.142".parse().unwrap());
        assert_eq!(place.city, Some("London"));
        assert_eq!(network, None);
        assert!(matches!(
            Databases::fetch(&agent, &base, published.previous()),
            Err(FetchError::Unpublished)
        ));
    }

    fn serve_file(stream: TcpStream, published: Month) {
        let mut reader = BufReader::new(stream.try_clone().expect("clone"));
        let mut line = String::new();
        reader.read_line(&mut line).expect("request line");
        loop {
            let mut h = String::new();
            if reader.read_line(&mut h).is_err() || h == "\r\n" || h.is_empty() {
                break;
            }
        }
        let path = line.split(' ').nth(1).unwrap_or("");
        let file = match path.strip_prefix('/') {
            Some(p) if p == format!("dbip-city-lite-{published}.mmdb.gz") => Some(CITY),
            Some(p) if p == format!("dbip-asn-lite-{published}.mmdb.gz") => Some(ASN),
            _ => None,
        };
        let mut stream = stream;
        match file {
            Some(bytes) => {
                let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
                gz.write_all(bytes).expect("gzip");
                let gz = gz.finish().expect("gzip");
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    gz.len()
                )
                .expect("head");
                stream.write_all(&gz).expect("body");
            }
            None => {
                write!(
                    stream,
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
                .expect("head");
            }
        }
    }

    /// Head and body of one request over a fresh connection. Blocking, hence
    /// the multi-thread runtime in every test using it: on a current-thread
    /// runtime this read would starve the server it waits for.
    fn request(port: u16, line: &str, extra: &[&str]) -> (String, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
        let extra: String = extra.iter().map(|h| format!("{h}\r\n")).collect();
        write!(
            stream,
            "{line}\r\nHost: localhost\r\n{extra}Connection: close\r\n\r\n"
        )
        .expect("write");
        let mut reader = BufReader::new(stream);
        let mut head = String::new();
        loop {
            let mut l = String::new();
            reader.read_line(&mut l).expect("read head");
            if l == "\r\n" || l.is_empty() {
                break;
            }
            head.push_str(&l);
        }
        let mut body = String::new();
        reader.read_to_string(&mut body).expect("read body");
        (head, body)
    }
}
