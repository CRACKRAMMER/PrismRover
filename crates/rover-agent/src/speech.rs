//! Hybrid Speech Dictation Host Service (Zero-CGO):
//! - Proxies audio recordings (`base64`) to a user-selected OpenAI-compatible
//!   API Profile's `/audio/transcriptions` (Whisper) endpoint without ever
//!   exposing API keys to clients.
//! - Applies customizable technical glossary corrections (`custom_words`) and
//!   deterministic CN/EN filler-word cleanup (inspired by T3 Code's `SpeechService`).

use crate::profiles::{ProfileStore, StoredApiProfile};
use sha2::{Digest, Sha256};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use rand::RngCore;
use regex::Regex;
use rover_crypto::atomic;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, RwLock};

const SPEECH_CONFIG_FILE: &str = "speech_config.json";
const MAX_AUDIO_BYTES: usize = 16 * 1024 * 1024; // 16 MiB cap
const MAX_CUSTOM_WORDS: usize = 200;
const MAX_CUSTOM_WORD_CHARS: usize = 64;
const MAX_MIME_SUBTYPE_LEN: usize = 64;
const MAX_MODEL_LEN: usize = 128;
const MAX_LANGUAGE_LEN: usize = 32;
const MAX_FILENAME_LEN: usize = 64;

static EN_FILLERS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:um+|uh+|er+|ah+|you know|sort of|kind of)\b[,\s]*")
        .expect("static en filler regex")
});
static ZH_FILLERS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:嗯+|啊+|呃+|那个|就是说|然后呢|怎么说呢)[，,、\s]*")
        .expect("static zh filler regex")
});
static MULTI_SPACE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[ \t]{2,}").expect("static multi-space regex"));

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechDictationConfig {
    /// "hybrid" (Web Speech live + Whisper fallback) | "web_speech" | "whisper_api"
    #[serde(default = "default_mode")]
    pub mode: String,
    /// Optional OpenAI-compatible API Profile ID used for `/audio/transcriptions`.
    #[serde(default)]
    pub whisper_profile_id: String,
    #[serde(default = "default_whisper_model")]
    pub whisper_model: String,
    #[serde(default)]
    pub language: String,
    #[serde(default = "default_true")]
    pub filler_cleanup: bool,
    /// Map of misheard phrases -> canonical technical terms (e.g., "work tree" -> "Worktree").
    #[serde(default = "default_custom_words")]
    pub custom_words: BTreeMap<String, String>,
}

fn default_mode() -> String {
    "hybrid".into()
}

fn default_whisper_model() -> String {
    "whisper-1".into()
}

fn default_true() -> bool {
    true
}

pub fn default_custom_words() -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for (k, v) in [
        ("prism rover", "PrismRover"),
        ("prover d", "proverd"),
        ("prover coord", "prover-coord"),
        ("work tree", "Worktree"),
        ("web rtc", "WebRTC"),
        ("d t l s", "DTLS"),
        ("s q lite", "SQLite"),
        ("f t s 5", "FTS5"),
        ("m c p", "MCP"),
        ("t s net", "tsnet"),
        ("tail scale", "Tailscale"),
        ("zero tier", "ZeroTier"),
    ] {
        map.insert(k.to_string(), v.to_string());
    }
    map
}

impl Default for SpeechDictationConfig {
    fn default() -> Self {
        Self {
            mode: default_mode(),
            whisper_profile_id: String::new(),
            whisper_model: default_whisper_model(),
            language: String::new(),
            filler_cleanup: true,
            custom_words: default_custom_words(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechTranscribeResult {
    pub raw_text: String,
    pub cleaned_text: String,
    pub backend: String,
}

fn validate_audio_mime_type(raw: &str) -> Result<String, String> {
    if raw.chars().any(|c| c.is_control()) {
        return Err("invalid audio mime type: control characters are forbidden".into());
    }
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    let Some(subtype) = lower.strip_prefix("audio/") else {
        return Err(format!("invalid audio mime type: {trimmed:?}"));
    };
    if subtype.is_empty()
        || subtype.len() > MAX_MIME_SUBTYPE_LEN
        || !subtype
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphanumeric())
        || !subtype
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
    {
        return Err(format!("invalid audio mime type: {trimmed:?}"));
    }
    Ok(lower)
}

fn validate_filename(raw: &str) -> Result<String, String> {
    if raw.chars().any(|c| c.is_control()) {
        return Err("invalid filename: control characters are forbidden".into());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_FILENAME_LEN
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphanumeric())
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return Err(format!("invalid filename: {trimmed:?}"));
    }
    Ok(trimmed.to_string())
}

fn validate_whisper_model(raw: &str) -> Result<String, String> {
    if raw.chars().any(|c| c.is_control()) {
        return Err("invalid whisper model: control characters are forbidden".into());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_MODEL_LEN
        || trimmed.contains("--")
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '/' | ':'))
    {
        return Err(format!("invalid whisper model: {trimmed:?}"));
    }
    Ok(trimmed.to_string())
}

fn validate_language(raw: &str) -> Result<String, String> {
    if raw.chars().any(|c| c.is_control()) {
        return Err("invalid language: control characters are forbidden".into());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.len() > MAX_LANGUAGE_LEN
        || trimmed.contains("--")
        || !trimmed
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic())
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err(format!("invalid language code: {trimmed:?}"));
    }
    Ok(trimmed.to_string())
}

fn sanitize_custom_words(raw: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for (wrong, right) in raw {
        if out.len() >= MAX_CUSTOM_WORDS {
            break;
        }
        let w = wrong.trim();
        let r = right.trim();
        if w.is_empty()
            || r.is_empty()
            || w.chars().count() > MAX_CUSTOM_WORD_CHARS
            || r.chars().count() > MAX_CUSTOM_WORD_CHARS
        {
            continue;
        }
        out.insert(w.to_string(), r.to_string());
    }
    out
}

fn sanitize_loaded_config(mut cfg: SpeechDictationConfig) -> SpeechDictationConfig {
    if !matches!(cfg.mode.as_str(), "hybrid" | "web_speech" | "whisper_api") {
        cfg.mode = default_mode();
    }
    cfg.whisper_model = validate_whisper_model(&cfg.whisper_model)
        .unwrap_or_else(|_| default_whisper_model());
    cfg.language = validate_language(&cfg.language).unwrap_or_default();
    cfg.custom_words = sanitize_custom_words(&cfg.custom_words);
    cfg
}

/// Deterministic post-processing: removes CN/EN filler words and applies technical
/// glossary replacements.
pub fn clean_transcript(raw: &str, cfg: &SpeechDictationConfig) -> String {
    let mut text = raw.trim().to_string();
    if text.is_empty() {
        return text;
    }
    if cfg.filler_cleanup {
        text = EN_FILLERS_RE.replace_all(&text, " ").to_string();
        text = ZH_FILLERS_RE.replace_all(&text, "").to_string();
    }
    // Match the original speech once. A replacement must never be expanded
    // again by a later rule (a small dictionary can otherwise grow exponentially).
    let mut terms = BTreeMap::new();
    for (key, value) in sanitize_custom_words(&cfg.custom_words) {
        terms.entry(key.to_lowercase()).or_insert(value);
    }
    if !terms.is_empty() {
        let mut words: Vec<_> = terms.keys().collect();
        words.sort_by_key(|w| std::cmp::Reverse(w.chars().count()));
        let alternatives = words.iter().map(|s| regex::escape(s)).collect::<Vec<_>>().join("|");
        if let Ok(re) = Regex::new(&format!("(?i:{alternatives})")) {
            text = re.replace_all(&text, |hit: &regex::Captures<'_>| {
                terms.get(&hit[0].to_lowercase()).cloned().unwrap_or_else(|| hit[0].to_owned())
            }).into_owned();
        }
    }
    text = MULTI_SPACE_RE.replace_all(&text, " ").to_string();
    text.trim().to_string()
}

pub struct SpeechService {
    profiles: Arc<ProfileStore>,
    config_path: Option<PathBuf>,
    config: RwLock<SpeechDictationConfig>,
    inflight: tokio::sync::Semaphore,
}

impl SpeechService {
    pub fn open(profiles: Arc<ProfileStore>, data_dir: Option<&Path>) -> Arc<Self> {
        let config_path = data_dir
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| p.join(SPEECH_CONFIG_FILE));
        let cfg = config_path
            .as_ref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|raw| serde_json::from_str::<SpeechDictationConfig>(&raw).ok())
            .map(sanitize_loaded_config)
            .unwrap_or_default();
        Arc::new(Self {
            profiles,
            config_path,
            config: RwLock::new(cfg),
            inflight: tokio::sync::Semaphore::new(1),
        })
    }

    pub fn config(&self) -> SpeechDictationConfig {
        self.config.read().expect("speech config poisoned").clone()
    }

    pub fn set_config(&self, next: SpeechDictationConfig) -> Result<SpeechDictationConfig, String> {
        self.update_config(next, None, None)
    }

    fn config_version(cfg: &SpeechDictationConfig) -> String {
        hex::encode(Sha256::digest(serde_json::json!(cfg).to_string().as_bytes()))
    }

    pub fn update_config(
        &self,
        mut next: SpeechDictationConfig,
        expected: Option<&str>,
        expected_profile: Option<&str>,
    ) -> Result<SpeechDictationConfig, String> {
        if !matches!(next.mode.as_str(), "hybrid" | "web_speech" | "whisper_api") {
            next.mode = "hybrid".into();
        }
        if next.whisper_model.chars().any(|c| c.is_control()) {
            return Err("invalid whisper model: control characters are forbidden".into());
        }
        next.whisper_model = if next.whisper_model.trim().is_empty() {
            default_whisper_model()
        } else {
            validate_whisper_model(&next.whisper_model)?
        };
        next.language = validate_language(&next.language)?;
        next.custom_words = sanitize_custom_words(&next.custom_words);
        let mut current = self.config.write().expect("speech config poisoned");
        if expected.is_some_and(|version| version != Self::config_version(&current)) {
            return Err("dictation configuration changed; reload before saving".into());
        }
        if !next.whisper_profile_id.is_empty() {
            let profile = self.profiles.get_raw(&next.whisper_profile_id)
                .filter(|p| p.protocol == "openai_compat")
                .ok_or("choose an existing OpenAI-compatible transcription profile")?;
            if expected_profile.is_some_and(|version| version != profile.updated_at) {
                return Err("transcription profile changed; reload before saving".into());
            }
        }
        if let Some(ref p) = self.config_path {
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let bytes = serde_json::to_vec_pretty(&next).map_err(|e| e.to_string())?;
            atomic::replace_private(p, &bytes).map_err(|e| format!("save speech config: {e}"))?;
        }
        *current=next.clone();
        Ok(next)
    }

    /// Freeze the target before recording. No API key, audio or endpoint
    /// is stored in the opaque version, sent to paired devices, or logged.
    fn target_version(cfg:&SpeechDictationConfig,profile:&StoredApiProfile)->String{
        let binding=serde_json::json!([cfg.mode, cfg.whisper_model, cfg.language,
            profile.id, profile.protocol, profile.base_url, profile.updated_at]);
        hex::encode(Sha256::digest(binding.to_string().as_bytes()))
    }

    pub fn client_config(&self, local:bool, control:bool)->serde_json::Value{
        let mut cfg=self.config();
        let revision=if control && cfg.mode!="web_speech" {
            self.profiles.get_raw(&cfg.whisper_profile_id)
                .filter(|p|p.protocol=="openai_compat")
                .map(|p|Self::target_version(&cfg,&p))
        }else{None};
        if !local {
           cfg.whisper_profile_id.clear();
           cfg.custom_words.clear();
        }
        Self::config_response(&cfg, local, revision)
    }

    pub fn saved_config(&self, cfg: &SpeechDictationConfig) -> serde_json::Value {
        Self::config_response(cfg, true, None)
    }

    fn config_response(cfg: &SpeechDictationConfig, local: bool, revision: Option<String>) -> serde_json::Value {
        let mut result=serde_json::json!(cfg);
        if local {result["configRevision"]=Self::config_version(cfg).into();}
        if let Some(version)=revision {result["destinationRevision"]=version.into();}
        result
    }

    /// Transcribes base64-encoded audio via the selected OpenAI-compatible Profile's
    /// `/audio/transcriptions` endpoint using a manual RFC 7578 multipart body
    /// (zero extra reqwest/CGO dependencies).
    pub async fn transcribe_audio(
        &self,
        audio_base64: &str,
        mime_type: &str,
        expected_revision: &str,
    ) -> Result<SpeechTranscribeResult, String> {
        let _permit=self.inflight.try_acquire().map_err(|_|"Transcription already in progress")?;
        let cfg = self.config();
        let prof = self.profiles.get_raw(&cfg.whisper_profile_id)
            .filter(|p|p.protocol=="openai_compat").ok_or("Whisper profile not configured")?;
        if cfg.mode=="web_speech" || expected_revision!=Self::target_version(&cfg,&prof) {
            return Err("Transcription settings changed. Record again.".into());
        }
        crate::profiles::validate_endpoint(&prof.base_url)?;
        if audio_base64.len()>MAX_AUDIO_BYTES.div_ceil(3)*4{
            return Err("audio payload too large".into());
        }
        let api_key = prof.resolved_api_key();
        if api_key.is_empty() {
            return Err(format!("API Profile '{}' 缺少 API Key", prof.name));
        }

        let bytes = STANDARD
            .decode(audio_base64.trim())
            .map_err(|e| format!("invalid audio base64: {e}"))?;
        if bytes.is_empty() || bytes.len() > MAX_AUDIO_BYTES {
            return Err(format!(
                "audio payload empty or exceeds {} MiB",
                MAX_AUDIO_BYTES / (1024 * 1024)
            ));
        }

        if mime_type.chars().any(|c| c.is_control()) {
            return Err("invalid audio mime type: control characters are forbidden".into());
        }
        let safe_mime = if mime_type.trim().is_empty() {
            "audio/webm".to_string()
        } else {
            validate_audio_mime_type(mime_type)?
        };
        let ext = if safe_mime.contains("mp4") || safe_mime.contains("m4a") {
            "m4a"
        } else if safe_mime.contains("wav") {
            "wav"
        } else if safe_mime.contains("ogg") {
            "ogg"
        } else {
            "webm"
        };

        let (content_type, body) = build_multipart_transcription_body(
            &bytes,
            &format!("dictation.{ext}"),
            &safe_mime,
            &cfg.whisper_model,
            &cfg.language,
        )?;
        let trimmed_base = prof.base_url.trim().trim_end_matches('/');
        let endpoint = format!("{trimmed_base}/audio/transcriptions");
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(45))
            .redirect(reqwest::redirect::Policy::none())
            .build().map_err(|_|"cannot initialize transcription")?;
        let mut resp = client.post(&endpoint).bearer_auth(&api_key)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(body).send().await.map_err(|_|"transcription service unavailable")?;
        if !resp.status().is_success() {
            return Err(format!("transcription HTTP {}",resp.status().as_u16()));
        }
        let mut response=Vec::new();
        while let Some(part)=resp.chunk().await.map_err(|_|"cannot read transcription")?{
            if part.len()+response.len()>256*1024 {return Err("transcript too long".into());}
            response.extend_from_slice(&part);
        }
        let raw_text = serde_json::from_slice::<serde_json::Value>(&response).ok()
            .and_then(|v|v["text"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned))
            .ok_or("invalid transcription response")?;
        let fresh=self.config();
        if self.profiles.get_raw(&fresh.whisper_profile_id).is_none_or(|p|Self::target_version(&fresh,&p) != expected_revision) {
            return Err("Transcription settings changed. Record again.".into());
        }
        let cleaned_text = clean_transcript(&raw_text, &cfg);
        Ok(SpeechTranscribeResult {
            raw_text,
            cleaned_text,
            backend: "whisper_api".into(),
        })
    }
}

fn build_multipart_transcription_body(
    audio_bytes: &[u8],
    filename: &str,
    mime_type: &str,
    model: &str,
    language: &str,
) -> Result<(String, Vec<u8>), String> {
    let safe_filename = validate_filename(filename)?;
    let safe_mime = validate_audio_mime_type(mime_type)?;
    let safe_model = validate_whisper_model(model)?;
    let safe_language = validate_language(language)?;

    let mut rnd = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut rnd);
    let boundary = format!("----PrismRoverSpeech{}", hex::encode(rnd));
    if safe_model.contains(&boundary) || safe_language.contains(&boundary) {
        return Err("invalid multipart field: boundary collision".into());
    }
    let mut out = Vec::with_capacity(audio_bytes.len() + 512);

    let mut push_field = |name: &str, val: &str| {
        out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        out.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n{val}\r\n").as_bytes(),
        );
    };
    push_field("model", &safe_model);
    if !safe_language.is_empty() {
        push_field("language", &safe_language);
    }
    out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    out.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"file\"; filename=\"{safe_filename}\"\r\nContent-Type: {safe_mime}\r\n\r\n"
        )
        .as_bytes(),
    );
    out.extend_from_slice(audio_bytes);
    out.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    Ok((format!("multipart/form-data; boundary={boundary}"), out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_zh_en_fillers_and_normalizes_technical_glossary() {
        let cfg = SpeechDictationConfig::default();
        let raw = "嗯，那个，帮我检查一下 web rtc 的 d t l s 指纹和 work tree 清理逻辑，um, you know, 还有 prover d 日志";
        let cleaned = clean_transcript(raw, &cfg);
        assert!(cleaned.contains("WebRTC"));
        assert!(cleaned.contains("DTLS"));
        assert!(cleaned.contains("Worktree"));
        assert!(cleaned.contains("proverd"));
        assert!(!cleaned.contains("那个"));
        assert!(!cleaned.to_lowercase().contains("you know"));
    }

    #[test]
    fn builds_valid_rfc7578_multipart_whisper_body() {
        let (ct, body) = build_multipart_transcription_body(
            b"FAKE_AUDIO",
            "dictation.webm",
            "audio/webm",
            "whisper-1",
            "zh",
        )
        .unwrap();
        assert!(ct.starts_with("multipart/form-data; boundary=----PrismRoverSpeech"));
        let as_str = String::from_utf8_lossy(&body);
        assert!(as_str.contains("name=\"model\"\r\n\r\nwhisper-1"));
        assert!(as_str.contains("name=\"language\"\r\n\r\nzh"));
        assert!(as_str.contains("filename=\"dictation.webm\""));
        assert!(as_str.contains("FAKE_AUDIO"));
    }

    #[test]
    fn rejects_crlf_and_boundary_injection_in_multipart_fields() {
        for bad_mime in [
            "audio/webm\r\nX-Injected: 1",
            "audio/webm\nContent-Disposition: form-data; name=\"evil\"",
            "audio/webm\0",
            "audio/webm; codecs=opus",
            "text/html",
            "audio/",
            "audio/-bad",
            "   \r\n",
        ] {
            assert!(
                build_multipart_transcription_body(
                    b"FAKE",
                    "dictation.webm",
                    bad_mime,
                    "whisper-1",
                    "en",
                )
                .is_err(),
                "expected invalid mime_type to be rejected: {bad_mime:?}"
            );
        }

        for good_mime in [
            "audio/webm",
            "audio/mp4",
            "audio/x-wav",
            "audio/vnd.wave",
            "audio/mp4+opus",
        ] {
            assert!(
                build_multipart_transcription_body(
                    b"FAKE",
                    "dictation.webm",
                    good_mime,
                    "whisper-1",
                    "en-US",
                )
                .is_ok(),
                "expected valid mime_type to pass: {good_mime:?}"
            );
        }

        for bad_model in [
            "whisper-1\r\n--boundary\r\nContent-Disposition: form-data; name=\"x\"\r\n\r\ny",
            "whisper-1\nX-Evil: 1",
            "whisper-1\0",
            "--PrismRoverSpeech0000",
            "whisper--1",
            "whisper 1",
            "",
        ] {
            assert!(
                build_multipart_transcription_body(
                    b"FAKE",
                    "dictation.webm",
                    "audio/webm",
                    bad_model,
                    "en",
                )
                .is_err(),
                "expected invalid model to be rejected: {bad_model:?}"
            );
        }

        for bad_lang in [
            "en\r\nX-Injected: 1",
            "zh\n--boundary",
            "en\0",
            "--boundary",
            "zh; evil=1",
            "123",
        ] {
            assert!(
                build_multipart_transcription_body(
                    b"FAKE",
                    "dictation.webm",
                    "audio/webm",
                    "whisper-1",
                    bad_lang,
                )
                .is_err(),
                "expected invalid language to be rejected: {bad_lang:?}"
            );
        }

        for bad_filename in [
            "dictation.webm\"\r\nContent-Type: text/html",
            "../evil.webm",
            "dir/file.webm",
            "file\"name.webm",
        ] {
            assert!(
                build_multipart_transcription_body(
                    b"FAKE",
                    bad_filename,
                    "audio/webm",
                    "whisper-1",
                    "en",
                )
                .is_err(),
                "expected invalid filename to be rejected: {bad_filename:?}"
            );
        }

        let profiles = Arc::new(ProfileStore::open(None).unwrap());
        let svc = SpeechService::open(profiles, None);
        assert!(svc
            .set_config(SpeechDictationConfig {
                whisper_model: "whisper-1\r\nEvil: 1".into(),
                ..Default::default()
            })
            .is_err());
        assert!(svc
            .set_config(SpeechDictationConfig {
                language: "en\r\nEvil: 1".into(),
                ..Default::default()
            })
            .is_err());
    }

    #[test]
    fn dictation_revision_does_not_leak_or_allow_stale_writes() {
        let profiles = Arc::new(ProfileStore::open(None).unwrap());
        let svc = SpeechService::open(profiles, None);
        let before = svc.client_config(true, true);
        let stamp = before["configRevision"].as_str().unwrap();
        let next = SpeechDictationConfig {language: "zh".into(), ..Default::default()};
        let saved = svc.update_config(next, Some(stamp), None).unwrap();
        assert_eq!(svc.client_config(true, true)["configRevision"], svc.saved_config(&saved)["configRevision"]);
        assert!(svc.update_config(Default::default(), Some(stamp), None).is_err());
        assert_eq!(svc.config().language, "zh");
        for control in [true, false] {
            assert!(svc.client_config(false, control).get("configRevision").is_none());
        }
    }

    #[test]
    fn glossary_replacements_are_literal_and_never_recursive() {
        let cfg = SpeechDictationConfig { custom_words: BTreeMap::from([
            ("a".into(), "bbbb".into()), ("b".into(), "cccc".into()),
            ("b b".into(), "$&".into())]), ..Default::default()};
        assert_eq!(clean_transcript("A b b B", &cfg), "bbbb $& cccc");
    }

    #[test]
    fn bounds_excessive_custom_words_in_config_and_clean_transcript() {
        let mut oversized = BTreeMap::new();
        for i in 0..350 {
            oversized.insert(format!("term_{i:03}"), format!("REPL_{i:03}"));
        }
        let long_key = "k".repeat(MAX_CUSTOM_WORD_CHARS + 10);
        let long_val = "v".repeat(MAX_CUSTOM_WORD_CHARS + 10);
        oversized.insert(long_key.clone(), "SHORT".into());
        oversized.insert("short_key".into(), long_val.clone());

        let profiles = Arc::new(ProfileStore::open(None).unwrap());
        let svc = SpeechService::open(profiles, None);
        let saved = svc
            .set_config(SpeechDictationConfig {
                custom_words: oversized.clone(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(saved.custom_words.len(), MAX_CUSTOM_WORDS);
        assert!(!saved.custom_words.contains_key(&long_key));
        assert!(!saved.custom_words.contains_key("short_key"));
        assert!(saved
            .custom_words
            .iter()
            .all(|(k, v)| k.chars().count() <= MAX_CUSTOM_WORD_CHARS
                && v.chars().count() <= MAX_CUSTOM_WORD_CHARS));

        // Even when called directly with an unsanitized config, clean_transcript enforces bounds.
        let direct_cfg = SpeechDictationConfig {
            filler_cleanup: false,
            custom_words: oversized,
            ..Default::default()
        };
        let input = format!("term_000 term_250 {long_key} short_key");
        let cleaned = clean_transcript(&input, &direct_cfg);
        assert!(cleaned.contains("REPL_000"));
        assert!(cleaned.contains("term_250"));
        assert!(!cleaned.contains("REPL_250"));
        assert!(cleaned.contains(&long_key));
        assert!(cleaned.contains("short_key"));
    }
}
