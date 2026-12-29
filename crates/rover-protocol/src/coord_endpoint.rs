//! Shared trust boundary for the coordinator, both HTTP and signaling.
//! Local plain HTTP is restricted to loopback for private deployments and tests.
use url::{Host, Url};

pub fn endpoint(value: &str) -> Result<Url, &'static str> {
    const ERROR: &str = "invalid coordinator address (HTTPS or loopback required)";
    let raw = value.trim();
    if raw.len() > 2048 || raw.contains(['\\', '@']) || raw.chars().any(char::is_control) {
        return Err(ERROR);
    }
    let parsed = Url::parse(raw).map_err(|_| ERROR)?;
    let loopback = match parsed.host().ok_or(ERROR)? {
        Host::Domain(name) => name == "localhost",
        Host::Ipv4(ip) => ip.is_loopback(),
        Host::Ipv6(ip) => ip.is_loopback(),
    };
    if !(parsed.scheme() == "https" || loopback && parsed.scheme() == "http")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || parsed.port() == Some(0)
    {
        return Err(ERROR);
    }
    Ok(parsed)
}

pub fn valid_device_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        && !matches!(id, "." | "..")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coordinator_matching_uses_parsed_authority() {
        for bad in [
            "http://localhost.other.test",
            "http://127.0.0.1.other.test/",
            "http://localhost@outside.test",
            "http://192.168.2.1",
            "https://u:p@example.org",
            "https://host/?x",
            "https://host/#hash",
            "ftp://localhost",
            "https://host:0",
        ] {
            assert!(endpoint(bad).is_err(), "{bad}");
        }
        for good in [
            "https://example.org/prover",
            "http://localhost:1234",
            "http://127.0.0.1",
            "http://[::1]:5010",
        ] {
            assert!(endpoint(good).is_ok());
        }
        for bad in ["", "..", "a?b", "a&b", "a/../", "id\n"] {
            assert!(!valid_device_id(bad));
        }
        assert!(valid_device_id("dev_ex-1"));
    }
}
