//! Signed, data-only extension packages. No archive extraction, native code,
//! imported JS, remote URLs or platform handles in the third-party contract.
//! A valid signature proves continuity of publisher, never official trust.
use ring::signature::{UnparsedPublicKey, ED25519};
use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};

pub const API_VERSION: &str = "1.5.0";
pub const MAX_BYTES: usize = 256 * 1024;
const DOMAIN: &str = "PRISMROVER:PLUGIN:1\n";
type Check<T> = Result<T, &'static str>;

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Envelope {
    pub public_key: String,
    pub signature: String,
    pub payload: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    manifest: Manifest,
    files: Vec<Asset>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Asset {
    path: String,
    content: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub manifest_version: u32,
    pub id: String,
    pub publisher: String,
    pub version: String,
    pub engines: Engines,
    pub surfaces: Vec<String>,
    pub activation_events: Vec<String>,
    pub requires: Vec<String>,
    pub permissions: Vec<Capability>,
    pub contributes: Contributions,
    pub assets: Vec<String>,
    pub services: Vec<serde_json::Value>,
    pub data_schema: u32,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Engines {
    pub rover: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Capability {
    pub id: String,
    pub reason: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Contributions {
    pub commands: Vec<Command>,
    pub views: Vec<View>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Command {
    pub id: String,
    pub title: String,
    pub view: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct View {
    pub id: String,
    pub kind: String,
    pub asset: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Panel {
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub fields: Vec<Field>,
    #[serde(default)]
    pub template: Option<String>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Field {
    pub id: String,
    pub label: String,
    pub kind: String,
    #[serde(default)]
    pub options: Vec<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub manifest: Manifest,
    pub fingerprint: String,
    pub digest: String,
}

pub struct Verified {
    pub summary: Summary,
    pub panels: BTreeMap<String, Panel>,
}

fn text(s: &str, max: usize) -> bool {
    !s.trim().is_empty()
        && s.len() <= max
        && !s
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}

fn slug(s: &str) -> bool {
    (1..=40).contains(&s.len())
        && s.as_bytes()[0].is_ascii_lowercase()
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !matches!(
            s,
            "constructor" | "prototype" | "con" | "prn" | "aux" | "nul" | "clock"
        )
        && !(s.len() == 4
            && (s.starts_with("lpt") || s.starts_with("com"))
            && s.as_bytes()[3].is_ascii_digit())
}
fn asset_path(path: &str) -> bool {
    path.strip_prefix("views/")
        .and_then(|p| p.strip_suffix(".json"))
        .is_some_and(slug)
}
fn unique(strs: &[String]) -> bool {
    strs.iter().collect::<HashSet<_>>().len() == strs.len()
}

fn compatible(m: &Manifest) -> Check<()> {
    let version = Version::parse(&m.version).map_err(|_| "invalid package version")?;
    if m.manifest_version != 1
        || m.data_schema != 1
        || !version.pre.is_empty()
        || !version.build.is_empty()
        || !m.requires.is_empty()
        || m.surfaces != ["desktop"]
        || m.engines.rover.len() > 64
        || !VersionReq::parse(
            &m.engines
                .rover
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(", "),
        )
        .is_ok_and(|range| range.matches(&Version::new(1, 5, 0)))
    {
        return Err("unsupported plugin API, data format, surface or dependency");
    }
    if !slug(&m.publisher)
        || matches!(
            m.publisher.as_str(),
            "bi" | "prism" | "prismrover" | "rover" | "official" | "builtin" | "system" | "host"
        )
        || !m
            .id
            .strip_prefix(&format!("{}.", m.publisher))
            .is_some_and(slug)
    {
        return Err("invalid or reserved publisher namespace");
    }
    if !m.services.is_empty() {
        return Err("local packages cannot register native services");
    }
    let mut capabilities = HashSet::new();
    for request in &m.permissions {
        if !matches!(request.id.as_str(), "draft.insert" | "workflow.template")
            || !text(&request.reason, 256)
            || !capabilities.insert(&request.id)
        {
            return Err("invalid permission or missing rationale");
        }
    }
    Ok(())
}

fn check_panel(panel: &Panel, manifest: &Manifest) -> Check<()> {
    if !text(&panel.title, 100)
        || (!panel.description.is_empty() && !text(&panel.description, 500))
        || panel.fields.len() > 12
    {
        return Err("invalid form metadata");
    }
    let mut fields = HashSet::new();
    for f in &panel.fields {
        if !slug(&f.id)
            || !fields.insert(f.id.as_str())
            || !text(&f.label, 100)
            || !match f.kind.as_str() {
                "text" | "multiline" => f.options.is_empty(),
                "choice" => {
                    (2..=20).contains(&f.options.len())
                        && unique(&f.options)
                        && f.options.iter().all(|opt| text(opt, 100))
                }
                _ => false,
            }
        {
            return Err("invalid form field");
        }
    }
    if let Some(template) = &panel.template {
        if manifest.permissions.is_empty()
            || template.trim().is_empty()
            || template.len() > 4096
            || template
                .lines()
                .any(|line| !line.trim().is_empty() && !text(line, 4096))
        {
            return Err("templates require explicit capabilities and plain text");
        }
        // Only simple field references are accepted, no eval or nested expansion.
        let mut tail = template.as_str();
        while let Some((prefix, remainder)) = tail.split_once("{{") {
            let (id, rest) = remainder.split_once("}}").ok_or("invalid form reference")?;
            if prefix.contains("}}") || !fields.contains(id) {
                return Err("unknown form field");
            }
            tail = rest;
        }
        if tail.contains("}}") {
            return Err("invalid form reference");
        }
    }
    Ok(())
}
impl Summary {
    pub fn newer_than(&self, other: &str) -> bool {
        matches!((Version::parse(&self.manifest.version),Version::parse(other)),(Ok(new),Ok(old)) if new>old)
    }
}
impl Envelope {
    pub fn verify(&self) -> Check<Verified> {
        if self.public_key.len() != 64
            || self.signature.len() != 128
            || self.payload.len() > MAX_BYTES
        {
            return Err("invalid or oversized package");
        }
        let key = hex::decode(&self.public_key).map_err(|_| "invalid publisher key")?;
        let signature = hex::decode(&self.signature).map_err(|_| "invalid package signature")?;
        let signed = format!("{DOMAIN}{}", self.payload);
        UnparsedPublicKey::new(&ED25519, &key)
            .verify(signed.as_bytes(), &signature)
            .map_err(|_| "package integrity check failed")?;
        let Bundle { manifest, files } = serde_json::from_str::<Bundle>(&self.payload)
            .map_err(|_| "invalid manifest or undeclared fields")?;
        compatible(&manifest)?;
        let c = &manifest.contributes;
        if !(1..=16).contains(&c.commands.len())
            || !(1..=16).contains(&c.views.len())
            || files.len() != manifest.assets.len()
            || files.len() != c.views.len()
            || !unique(&manifest.assets)
            || !unique(&manifest.activation_events)
            || manifest.activation_events.len() > 32
        {
            return Err("invalid number of commands, views, assets or activations");
        }
        let mut panels = BTreeMap::new();
        for file in files {
            if !asset_path(&file.path)
                || !manifest.assets.contains(&file.path)
                || panels.contains_key(&file.path)
                || file.content.len() > 16384
            {
                return Err("unsafe, duplicate, missing or oversized asset");
            }
            let panel = serde_json::from_str(&file.content).map_err(|_| "invalid form asset")?;
            check_panel(&panel, &manifest)?;
            panels.insert(file.path, panel);
        }
        let prefix = format!("{}.", manifest.id);
        let owned = |id: &str| id.strip_prefix(&prefix).is_some_and(slug);
        let mut ids = HashSet::new();
        let mut paths = HashSet::new();
        for v in &c.views {
            if !owned(&v.id)
                || !ids.insert(&v.id)
                || !matches!(v.kind.as_str(), "declarative" | "isolated")
                || !panels.contains_key(&v.asset)
                || !paths.insert(&v.asset)
                || !c.commands.iter().any(|cmd| cmd.view == v.id)
            {
                return Err("invalid or duplicate view contribution");
            }
        }
        for cmd in &c.commands {
            if !owned(&cmd.id)
                || !ids.insert(&cmd.id)
                || !text(&cmd.title, 100)
                || !c.views.iter().any(|v| v.id == cmd.view)
                || !manifest
                    .activation_events
                    .contains(&format!("command:{}", cmd.id))
            {
                return Err("invalid or duplicate command contribution");
            }
        }
        for event in &manifest.activation_events {
            if !event
                .strip_prefix("command:")
                .is_some_and(|id| c.commands.iter().any(|cmd| cmd.id == id))
                && !event.strip_prefix("file:").is_some_and(slug)
            {
                return Err("unknown activation event");
            }
        }
        Ok(Verified {
            summary: Summary {
                manifest,
                fingerprint: hex::encode(Sha256::digest(&key)),
                digest: hex::encode(Sha256::digest(signed.as_bytes())),
            },
            panels,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use serde_json::{json, Value};
    fn fixture() -> Value {
        let manifest: Value = serde_json::from_str(include_str!(
            "../../../packages/extension-api/examples/summary/manifest.json"
        ))
        .unwrap();
        json!({"manifest":manifest,"files":[{"path":"views/summary.json","content":include_str!("../../../packages/extension-api/examples/summary/views/summary.json")}]})
    }
    fn package(payload: String) -> Envelope {
        let pair = Ed25519KeyPair::from_seed_unchecked(&[17; 32]).unwrap();
        Envelope {
            public_key: hex::encode(pair.public_key()),
            signature: hex::encode(pair.sign(format!("{DOMAIN}{payload}").as_bytes())),
            payload,
        }
    }
    #[test]
    fn signed_fixture_is_data_only_and_every_manifest_field_is_required() {
        let data = fixture();
        let valid = package(data.to_string()).verify().unwrap();
        assert_eq!(valid.panels.len(), 1);
        assert!(valid.summary.newer_than("0.99.0"));
        assert!(!valid.summary.newer_than("1.0.0"));
        for name in data["manifest"].as_object().unwrap().keys() {
            let mut broken = data.clone();
            broken["manifest"].as_object_mut().unwrap().remove(name);
            assert!(
                package(broken.to_string()).verify().is_err(),
                "missing {name}"
            );
        }
        let mut changed = package(data.to_string());
        changed.payload.push(' ');
        assert!(changed.verify().is_err());
    }
    #[test]
    fn a_signature_cannot_grant_native_execution_upgrade_privileges_or_ambiguous_assets() {
        for path in [
            "..",
            "/views/x.json",
            "views/../x.json",
            "views/con.json",
            "views/Panel.json",
            "views/aux.json",
            "views\\x.json",
            "views/foo:bar.json",
        ] {
            let mut data = fixture();
            data["files"][0]["path"] = json!(path);
            data["manifest"]["assets"][0] = json!(path);
            data["manifest"]["contributes"]["views"][0]["asset"] = json!(path);
            assert!(package(data.to_string()).verify().is_err());
        }
        for (name, value) in [
            ("entry", json!("bad.js")),
            ("services", json!([{"binary":"fake"}])),
            ("engines", json!({"rover":"^2.0.0"})),
            ("permissions", json!([{"id":"filesystem","reason":"demo"}])),
            ("dataSchema", json!(2)),
            ("activationEvents", json!(["startup"])),
        ] {
            let mut data = fixture();
            data["manifest"][name] = value;
            assert!(package(data.to_string()).verify().is_err());
        }
        let mut data = fixture();
        data["files"][0]["content"] = json!(r#"{"title":"Name","title":"Conflict"}"#);
        assert!(package(data.to_string()).verify().is_err());
    }
}
