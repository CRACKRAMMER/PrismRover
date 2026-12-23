//! Hybrid Speech Dictation Host Service (Zero-CGO):
//! - Proxies audio recordings (`base64`) to a user-selected OpenAI-compatible
//!   API Profile's `/audio/transcriptions` (Whisper) endpoint without ever
//!   exposing API keys to clients.
//! - Applies customizable technical glossary corrections (`custom_words`) and
//!   deterministic CN/EN filler-word cleanup (inspired by T3 Code's `SpeechService`).

use crate::profiles::ProfileStore;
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
    for (wrong, right) in &cfg.custom_words {
        let w = wrong.trim();
        let r = right.trim();
        if w.is_empty() || r.is_empty() {
            continue;
        }
        if let Ok(re) = Regex::new(&format!("(?i){}", regex::escape(w))) {
            text = re.replace_all(&text, r).to_string();
        }
    }
    text = MULTI_SPACE_RE.replace_all(&text, " ").to_string();
    text.trim().to_string()
}

pub struct SpeechService {
    profiles: Arc<ProfileStore>,
    config_path: Option<PathBuf>,
    config: RwLock<SpeechDictationConfig>,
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
            .unwrap_or_default();
        Arc::new(Self {
            profiles,
            config_path,
            config: RwLock::new(cfg),
        })
    }

    pub fn config(&self) -> SpeechDictationConfig {
        self.config.read().expect("speech config poisoned").clone()
    }

    pub fn set_config(&self, mut next: SpeechDictationConfig) -> Result<SpeechDictationConfig, String> {
        if !matches!(next.mode.as_str(), "hybrid" | "web_speech" | "whisper_api") {
            next.mode = "hybrid".into();
        }
        if next.whisper_model.trim().is_empty() {
            next.whisper_model = default_whisper_model();
        }
        *self.config.write().expect("speech config poisoned") = next.clone();
        if let Some(ref p) = self.config_path {
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let bytes = serde_json::to_vec_pretty(&next).map_err(|e| e.to_string())?;
            atomic::replace_private(p, &bytes).map_err(|e| format!("save speech config: {e}"))?;
        }
        Ok(next)
    }

    /// Transcribes base64-encoded audio via the selected OpenAI-compatible Profile's
    /// `/audio/transcriptions` endpoint using a manual RFC 7578 multipart body
    /// (zero extra reqwest/CGO dependencies).
    pub async fn transcribe_audio(
        &self,
        audio_base64: &str,
        mime_type: &str,
        profile_override: Option<&str>,
    ) -> Result<SpeechTranscribeResult, String> {
        let cfg = self.config();
        let profile_id = profile_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(cfg.whisper_profile_id.as_str());
        if profile_id.is_empty() {
            return Err("未配置用于语音转写的 OpenAI 兼容 API Profile，请先在设置 → 语音听写中选择 Profile".into());
        }
        let prof = self
            .profiles
            .get_raw(profile_id)
            .ok_or_else(|| format!("API Profile not found: {profile_id}"))?;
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

        let ext = if mime_type.contains("mp4") || mime_type.contains("m4a") {
            "m4a"
        } else if mime_type.contains("wav") {
            "wav"
        } else if mime_type.contains("ogg") {
            "ogg"
        } else {
            "webm"
        };
        let safe_mime = if mime_type.trim().is_empty() {
            "audio/webm"
        } else {
            mime_type.trim()
        };

        let (content_type, body) = build_multipart_transcription_body(
            &bytes,
            &format!("dictation.{ext}"),
            safe_mime,
            &cfg.whisper_model,
            &cfg.language,
        );
        let trimmed_base = prof.base_url.trim().trim_end_matches('/');
        if !trimmed_base.starts_with("https://") && !trimmed_base.starts_with("http://") {
            return Err("invalid Whisper API profile base URL scheme (expected http/https)".into());
        }
        let endpoint = format!("{trimmed_base}/audio/transcriptions");
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(45))
            .build()
            .map_err(|e| e.to_string())?;
        let resp = client
            .post(&endpoint)
            .bearer_auth(&api_key)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(body)
            .send()
            .await
            .map_err(|e| format!("whisper request failed: {e}"))?;
        let status = resp.status();
        let text_body = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("whisper HTTP {}: {}", status.as_u16(), text_body));
        }
        let raw_text = serde_json::from_str::<serde_json::Value>(&text_body)
            .ok()
            .and_then(|v| v.get("text").and_then(|t| t.as_str()).map(ToString::to_string))
            .unwrap_or(text_body);
        let cleaned_text = clean_transcript(&raw_text, &cfg);
        Ok(SpeechTranscribeResult {
            raw_text,
            cleaned_text,
            backend: format!("whisper_api:{}", prof.name),
        })
    }
}

fn build_multipart_transcription_body(
    audio_bytes: &[u8],
    filename: &str,
    mime_type: &str,
    model: &str,
    language: &str,
) -> (String, Vec<u8>) {
    let mut rnd = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut rnd);
    let boundary = format!("----PrismRoverSpeech{}", hex::encode(rnd));
    let mut out = Vec::with_capacity(audio_bytes.len() + 512);

    let mut push_field = |name: &str, val: &str| {
        out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        out.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n{val}\r\n").as_bytes(),
        );
    };
    push_field("model", model);
    if !language.trim().is_empty() {
        push_field("language", language.trim());
    }
    out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    out.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: {mime_type}\r\n\r\n"
        )
        .as_bytes(),
    );
    out.extend_from_slice(audio_bytes);
    out.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    (format!("multipart/form-data; boundary={boundary}"), out)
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
        );
        assert!(ct.starts_with("multipart/form-data; boundary=----PrismRoverSpeech"));
        let as_str = String::from_utf8_lossy(&body);
        assert!(as_str.contains("name=\"model\"\r\n\r\nwhisper-1"));
        assert!(as_str.contains("name=\"language\"\r\n\r\nzh"));
        assert!(as_str.contains("filename=\"dictation.webm\""));
        assert!(as_str.contains("FAKE_AUDIO"));
    }
}
