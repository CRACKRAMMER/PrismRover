//! Persistent trust is bound to both the TLS endpoint and the host's durable ID.
//! A pairing attempt may check a replacement, but may not commit it before
//! transport authentication, node.info and replay have succeeded.
use super::{normalize_fingerprint, DeviceVault, HashMap};
use url::Url;

const MISMATCH: &str = "host fingerprint changed, confirm a new pairing on the host";
const INVALID: &str = "invalid pinned host identity";

fn key(host: &str) -> Result<String, String> {
    let host = host.trim();
    if host.is_empty()
        || host.len() > 2048
        || host.contains('\\')
        || host.chars().any(char::is_control)
    {
        return Err(INVALID.into());
    }
    // Non-URL keys from earlier clients (including SSH aliases) retain their namespace.
    if !host.contains("://") {
        return Ok(host.to_owned());
    }
    let mut u = Url::parse(host).map_err(|_| INVALID)?;
    if !matches!(u.scheme(), "https" | "wss")
        || !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
        || u.port() == Some(0)
        || u.host().is_none()
    {
        return Err(INVALID.into());
    }
    u.set_scheme("wss").map_err(|_| INVALID)?;
    let path = u.path().trim_end_matches('/');
    let path = path
        .strip_suffix("/pair")
        .or_else(|| path.strip_suffix("/ws"))
        .unwrap_or(path);
    u.set_path(&format!("{path}/ws"));
    Ok(u.to_string())
}

fn normalized(fp: &str) -> Result<String, String> {
    let fingerprint = normalize_fingerprint(fp);
    if fingerprint.is_empty() {
        return Err("invalid SHA-256 certificate fingerprint".into());
    }
    Ok(fingerprint)
}

impl DeviceVault {
    fn canonical_pins(&self) -> Result<HashMap<String, String>, String> {
        let mut map = HashMap::new();
        for (host, fp) in self.read_map(&self.pins_path())? {
            let fp = normalized(&fp)?;
            if map
                .insert(key(&host)?, fp.clone())
                .is_some_and(|other| other != fp)
            {
                return Err("conflicting host fingerprints in local storage".into());
            }
        }
        Ok(map)
    }

    pub fn list_pinned_hosts(&self) -> Result<HashMap<String, String>, String> {
        let _g = self.lock()?;
        self.canonical_pins()
    }

    pub fn pin_host(&self, host: &str, fingerprint: &str) -> Result<String, String> {
        self.commit_host_pin(host, None, fingerprint, None)
    }

    /// Read-only preflight. In particular, never send the bearer or the
    /// one-time invitation to a different certificate on the same endpoint.
    pub fn check_host_pin(
        &self,
        endpoint: &str,
        node: Option<&str>,
        fingerprint: &str,
        previous: Option<&str>,
    ) -> Result<(), String> {
        self.host_pin(endpoint, node, fingerprint, previous, false)
            .map(|_| ())
    }

    /// Conditional update under the same OS file lock as other vault writes.
    pub fn commit_host_pin(
        &self,
        endpoint: &str,
        node: Option<&str>,
        fingerprint: &str,
        previous: Option<&str>,
    ) -> Result<String, String> {
        self.host_pin(endpoint, node, fingerprint, previous, true)
    }

    fn host_pin(
        &self,
        endpoint: &str,
        node: Option<&str>,
        fingerprint: &str,
        previous: Option<&str>,
        commit: bool,
    ) -> Result<String, String> {
        let current = normalized(fingerprint)?;
        let previous = previous.map(normalized).transpose()?;
        let mut keys = Vec::new();
        if !matches!(endpoint,"rtc"|"ssh") {
            keys.push(key(endpoint)?);
        }
        if let Some(id) = node {
            if id.is_empty()
                || id.len() > 160
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
            {
                return Err(INVALID.into());
            }
            keys.push(format!("node:{id}"));
        }
        if keys.is_empty() || previous.is_some() && node.is_none() {
            return Err(INVALID.into());
        }

        let _g = self.lock()?;
        let mut map = self.canonical_pins()?;
        let mut changed = false;
        let mut matched = false;
        for binding in keys {
            if let Some(pin) = map.get(&binding) {
                if pin == &current {
                    matched = true;
                    continue;
                }
                if previous.as_ref() != Some(pin) {
                    return Err(MISMATCH.into());
                }
                matched = true;
            }
            changed = true;
            map.insert(binding, current.clone());
        }
        if previous.is_some() && !matched {
            return Err(MISMATCH.into());
        }
        if commit && changed {
            self.write_map(&self.pins_path(), &map)?;
        }
        Ok(current)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rotation_requires_a_matching_confirmation_and_failed_dials_do_not_commit() {
        let dir = tempfile::tempdir().unwrap();
        let vault =
            DeviceVault::open_client(dir.path().to_owned(), "prism-rover", "PrismRover").unwrap();
        let endpoint = "wss://desk.test:5000/ws";
        let id = Some("node_A");
        let old = vault
            .commit_host_pin(endpoint, id, &"AA".repeat(32), None)
            .unwrap();
        let updated = "BB".repeat(32);
        assert!(vault
            .check_host_pin("wss://desk.test:5000/pair", None, &updated, None)
            .is_err());
        assert!(vault
            .check_host_pin("wss://alternate.test", id, &updated, None)
            .is_err());
        assert!(vault.check_host_pin("rtc", id, &updated, None).is_err());
        vault
            .check_host_pin("wss://desk.test:5000/pair", id, &updated, Some(&old))
            .unwrap();
        assert_eq!(vault.list_pinned_hosts().unwrap()["node:node_A"], old);
        let next = vault
            .commit_host_pin(endpoint, id, &updated, Some(&old))
            .unwrap();
        assert!(vault
            .commit_host_pin(endpoint, id, &"CC".repeat(32), Some(&old))
            .is_err());
        assert!(vault
            .commit_host_pin("wss://new.test", id, &old, None)
            .is_err());
        let stored = vault.list_pinned_hosts().unwrap();
        assert_eq!(stored["node:node_A"], next);
        assert_eq!(stored[endpoint], next);
        assert_eq!(stored.len(), 2);
    }
    #[test]
    fn malformed_or_conflicting_legacy_pins_never_disable_protection() {
        let dir = tempfile::tempdir().unwrap();
        let vault =
            DeviceVault::open_client(dir.path().to_owned(), "prism-rover", "PrismRover").unwrap();
        for invalid in [
            "",
            "https://user@host",
            "wss://host/ws?a",
            "http://host",
            "wss://host:0",
        ] {
            assert!(vault.pin_host(invalid, &"AA".repeat(32)).is_err());
        }
        let conflict =
            serde_json::json!({"https://host":"AA".repeat(32),"wss://host/ws":"BB".repeat(32)})
                .to_string();
        for raw in ["broken", conflict.as_str()] {
            std::fs::write(vault.pins_path(), raw).unwrap();
            assert!(vault.pin_host("wss://host/ws", &"CC".repeat(32)).is_err());
            assert_eq!(std::fs::read_to_string(vault.pins_path()).unwrap(), raw);
        }
    }
}
