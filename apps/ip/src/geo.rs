//! Where an address is, from DB-IP's free databases.
//!
//! DB-IP Lite (CC BY 4.0) rather than MaxMind's GeoLite2, because GeoLite2 needs
//! an account and a licence key to download, which is one more credential to
//! hold for a page that says where you are. Both are MaxMind DB files, so the
//! reader and record shapes are the same either way.
//!
//! The files are fetched by the process itself, not baked into the image or
//! mounted: DB-IP publishes a new month on the 1st, and an image only rebuilds
//! when this source changes, so a baked database would age with the code.

use flate2::read::GzDecoder;
use maxminddb::{Reader, geoip2};
use serde::Serialize;
use std::fmt;
use std::io::Read;
use std::net::IpAddr;
use std::time::{SystemTime, UNIX_EPOCH};

/// Upper bounds on a download, compressed and not. The city file is about
/// 60MB compressed and 130MB inflated; these leave room for growth while
/// keeping a wrong or hostile response from exhausting the pod's memory.
const MAX_COMPRESSED: u64 = 256 << 20;
const MAX_INFLATED: u64 = 512 << 20;

/// A calendar month, which is how DB-IP names its releases.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Month {
    year: i64,
    month: u32,
}

impl Month {
    /// The current month in UTC, which is the calendar DB-IP publishes on.
    pub fn now() -> Self {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        Self::from_days(i64::try_from(secs / 86_400).unwrap_or(0))
    }

    /// The month holding a day counted from 1970-01-01: the civil-from-days
    /// conversion from Howard Hinnant's date algorithms, to the month only.
    fn from_days(days: i64) -> Self {
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z.rem_euclid(146_097);
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let month = if mp < 10 { mp + 3 } else { mp - 9 };
        let year = yoe + era * 400 + i64::from(month <= 2);
        Self {
            year,
            month: u32::try_from(month).unwrap_or(1),
        }
    }

    pub fn previous(self) -> Self {
        match self.month {
            1 => Self {
                year: self.year - 1,
                month: 12,
            },
            m => Self {
                year: self.year,
                month: m - 1,
            },
        }
    }
}

impl fmt::Display for Month {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}-{:02}", self.year, self.month)
    }
}

/// Why a month's files could not be had.
#[derive(Debug)]
pub enum FetchError {
    /// DB-IP has not published that month: the normal state for the first
    /// hours of the 1st, when last month's is the newest there is.
    Unpublished,
    Failed(String),
}

impl fmt::Display for FetchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unpublished => f.write_str("not published yet"),
            Self::Failed(e) => f.write_str(e),
        }
    }
}

/// One month's city and ASN databases, held in memory.
pub struct Databases {
    pub month: Month,
    city: Reader<Vec<u8>>,
    asn: Reader<Vec<u8>>,
}

impl Databases {
    pub fn from_bytes(month: Month, city: Vec<u8>, asn: Vec<u8>) -> Result<Self, String> {
        Ok(Self {
            month,
            city: Reader::from_source(city).map_err(|e| format!("city database: {e}"))?,
            asn: Reader::from_source(asn).map_err(|e| format!("ASN database: {e}"))?,
        })
    }

    /// Downloads both files for a month from `base` (DB-IP's `/free`
    /// directory, or a stand-in in tests). Blocking: run it off the runtime.
    pub fn fetch(agent: &ureq::Agent, base: &str, month: Month) -> Result<Self, FetchError> {
        let city = download(agent, &format!("{base}/dbip-city-lite-{month}.mmdb.gz"))?;
        let asn = download(agent, &format!("{base}/dbip-asn-lite-{month}.mmdb.gz"))?;
        Self::from_bytes(month, city, asn).map_err(FetchError::Failed)
    }

    /// What the databases know about an address. A miss is an empty answer,
    /// not an error: private ranges, and the odd unallocated block, are in
    /// neither file.
    pub fn locate(&self, ip: IpAddr) -> (Place<'_>, Option<Network<'_>>) {
        let city = self
            .city
            .lookup(ip)
            .ok()
            .and_then(|r| r.decode::<geoip2::City>().ok().flatten());
        let asn = self
            .asn
            .lookup(ip)
            .ok()
            .and_then(|r| r.decode::<geoip2::Asn>().ok().flatten());
        (
            city.map(Place::from).unwrap_or_default(),
            asn.and_then(|a| {
                Some(Network {
                    asn: a.autonomous_system_number?,
                    organization: a.autonomous_system_organization,
                })
            }),
        )
    }
}

/// A gzipped file, inflated. A 404 is `Unpublished`; anything else is a
/// failure to retry later.
fn download(agent: &ureq::Agent, url: &str) -> Result<Vec<u8>, FetchError> {
    let response = agent.get(url).call().map_err(|e| match e {
        ureq::Error::StatusCode(404) => FetchError::Unpublished,
        e => FetchError::Failed(format!("{url}: {e}")),
    })?;
    let compressed = response
        .into_body()
        .into_with_config()
        .limit(MAX_COMPRESSED)
        .reader();
    let mut inflated = Vec::new();
    GzDecoder::new(compressed)
        .take(MAX_INFLATED)
        .read_to_end(&mut inflated)
        .map_err(|e| FetchError::Failed(format!("{url}: {e}")))?;
    Ok(inflated)
}

/// Where an address is. Every field is null when the databases do not say,
/// so a consumer's shape never depends on how much is known.
#[derive(Serialize, Default, Debug, PartialEq)]
pub struct Place<'a> {
    pub city: Option<&'a str>,
    pub region: Option<&'a str>,
    pub country: Option<Country<'a>>,
    pub continent: Option<Continent<'a>>,
    pub location: Option<Location>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Country<'a> {
    pub code: &'a str,
    pub name: Option<&'a str>,
    pub flag: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Continent<'a> {
    pub code: &'a str,
    pub name: Option<&'a str>,
}

/// The centre of whatever the database resolved to, usually a city: a
/// neighbourhood, not a street.
#[derive(Serialize, Debug, PartialEq)]
pub struct Location {
    pub latitude: f64,
    pub longitude: f64,
}

/// Who routes the address.
#[derive(Serialize, Debug, PartialEq)]
pub struct Network<'a> {
    pub asn: u32,
    pub organization: Option<&'a str>,
}

impl<'a> From<geoip2::City<'a>> for Place<'a> {
    fn from(c: geoip2::City<'a>) -> Self {
        Self {
            city: c.city.names.english,
            region: c.subdivisions.first().and_then(|s| s.names.english),
            country: c.country.iso_code.map(|code| Country {
                code,
                name: c.country.names.english,
                flag: flag(code),
            }),
            continent: c.continent.code.map(|code| Continent {
                code,
                name: c.continent.names.english,
            }),
            location: c
                .location
                .latitude
                .zip(c.location.longitude)
                .map(|(latitude, longitude)| Location {
                    latitude,
                    longitude,
                }),
        }
    }
}

/// A country's flag: its ISO 3166 code spelled in regional indicator symbols,
/// which is what a flag emoji is. None for anything that is not two letters,
/// such as DB-IP's `ZZ` for unknown — which would render as two boxed letters,
/// not a flag, so it is left out too.
pub fn flag(code: &str) -> Option<String> {
    let code = code.to_ascii_uppercase();
    if code.len() != 2 || !code.bytes().all(|b| b.is_ascii_uppercase()) || code == "ZZ" {
        return None;
    }
    code.chars()
        .map(|c| char::from_u32(0x1F1E6 + (c as u32 - 'A' as u32)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// MaxMind's own test databases (testdata/README.md): the same format and
    /// record shapes as DB-IP's, small enough to commit.
    fn fixture() -> Databases {
        Databases::from_bytes(
            Month {
                year: 2026,
                month: 12,
            },
            include_bytes!("../testdata/GeoIP2-City-Test.mmdb").to_vec(),
            include_bytes!("../testdata/GeoLite2-ASN-Test.mmdb").to_vec(),
        )
        .expect("fixtures open")
    }

    #[test]
    fn flags_are_regional_indicators() {
        assert_eq!(flag("GB").as_deref(), Some("🇬🇧"));
        assert_eq!(flag("se").as_deref(), Some("🇸🇪"));
        for code in ["", "G", "GBR", "G1", "ZZ", "é1"] {
            assert_eq!(flag(code), None, "{code}");
        }
    }

    #[test]
    fn months_follow_the_calendar() {
        let at = |days| Month::from_days(days).to_string();
        assert_eq!(at(0), "1970-01");
        assert_eq!(at(31), "1970-02");
        // 2024-02-29 and 2024-03-01: the leap day stays in February.
        assert_eq!(at(19_782), "2024-02");
        assert_eq!(at(19_783), "2024-03");
        // 2026-12-31 and 2027-01-01.
        assert_eq!(at(20_818), "2026-12");
        assert_eq!(at(20_819), "2027-01");
        assert_eq!(Month::from_days(20_819).previous().to_string(), "2026-12");
        assert_eq!(Month::from_days(20_818).previous().to_string(), "2026-11");
    }

    #[test]
    fn locates_a_city_and_its_network() {
        let db = fixture();
        let (place, _) = db.locate("81.2.69.142".parse().unwrap());
        assert_eq!(place.city, Some("London"));
        assert_eq!(place.region, Some("England"));
        assert_eq!(
            place.country,
            Some(Country {
                code: "GB",
                name: Some("United Kingdom"),
                flag: Some("🇬🇧".into()),
            })
        );
        assert_eq!(place.continent.map(|c| c.code), Some("EU"));
        assert!(place.location.is_some());

        let (_, network) = db.locate("1.128.0.0".parse().unwrap());
        assert_eq!(
            network,
            Some(Network {
                asn: 1221,
                organization: Some("Telstra Pty Ltd"),
            })
        );
    }

    #[test]
    fn an_unknown_address_is_an_empty_answer() {
        let db = fixture();
        let (place, network) = db.locate("10.0.0.1".parse().unwrap());
        assert_eq!(place, Place::default());
        assert_eq!(network, None);
    }
}
