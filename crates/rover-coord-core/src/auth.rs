//! Pluggable human authentication backends for `prover-coord`:
//! 1. **Citadel Native** (`CitadelProvider`): OAuth2+PKCE, `/internal/v1/auth/introspect`,
//!    `/api/v1/oauth/userinfo`, ForwardAuth v2 HMAC-SHA256 headers (`±60s` anti-replay),
//!    and non-blocking startup auto-registration (`/internal/v1/apps/register`).
//! 2. **Generic OIDC / JWKS** (`OidcProvider`): `.well-known/openid-configuration`,
//!    local JWKS verification (`RS256`, `ES256`, `EdDSA`) via `ring`, and PKCE exchange.

use axum::http::HeaderMap;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::Utc;
use rand::RngCore;
use ring::{digest, hmac, signature};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::RwLock;
use std::time::{Duration, Instant};
use thiserror::Error;
use url::form_urlencoded;

pub const CITADEL_MAX_CLOCK_SKEW_SECONDS: i64 = 60;

#[derive(Debug, Error)]
pub enum AuthError {
    #[error("auth: unauthenticated")]
    Unauthenticated,
    #[error("auth: forbidden")]
    Forbidden,
    #[error("auth: invalid signature")]
    InvalidSignature,
    #[error("auth: timestamp outside replay window")]
    ReplayDetected,
    #[error("auth: {0}")]
    Other(String),
}

pub type AuthResult<T> = Result<T, AuthError>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub user_id: String,
    pub email: String,
    pub name: String,
    pub global_role: String,
    pub app_role: String,
    pub allow_login: bool,
    pub allow_admin: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub permissions: Vec<String>,
    pub token_kind: String,
}

impl Identity {
    pub fn is_admin(&self) -> bool {
        self.allow_admin || self.global_role == "super_admin" || self.app_role == "admin"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenExchangeResult {
    pub access_token: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub refresh_token: String,
    pub token_type: String,
    pub expires_in: i64,
    pub identity: Identity,
}

pub type BoxAuthFut<'a, T> = Pin<Box<dyn Future<Output = AuthResult<T>> + Send + 'a>>;

pub trait AuthProvider: Send + Sync {
    fn name(&self) -> &'static str;
    fn authenticate_headers<'a>(&'a self, headers: &'a HeaderMap) -> BoxAuthFut<'a, Identity>;
    fn authenticate_token<'a>(&'a self, token: &'a str) -> BoxAuthFut<'a, Identity>;
    fn authorize_url(&self, state: &str, code_challenge: &str, redirect_uri: &str) -> String;
    fn exchange_code<'a>(
        &'a self,
        code: &'a str,
        code_verifier: &'a str,
        redirect_uri: &'a str,
    ) -> BoxAuthFut<'a, TokenExchangeResult>;
    fn start(&self) {}
}

pub fn extract_bearer(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get("authorization")?.to_str().ok()?.trim();
    if raw.len() > 7 && raw[..7].eq_ignore_ascii_case("bearer ") {
        let tok = raw[7..].trim();
        if !tok.is_empty() {
            return Some(tok.to_string());
        }
    }
    None
}

pub fn generate_pkce() -> (String, String) {
    let mut buf = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut buf);
    let verifier = URL_SAFE_NO_PAD.encode(buf);
    let sum = digest::digest(&digest::SHA256, verifier.as_bytes());
    let challenge = URL_SAFE_NO_PAD.encode(sum.as_ref());
    (verifier, challenge)
}

// ============================================================================
// Citadel Native AuthProvider
// ============================================================================

#[derive(Debug, Clone, Default)]
pub struct CitadelConfig {
    pub app_id: String,
    pub app_name: String,
    pub public_url: String,
    pub internal_url: String,
    pub internal_secret: String,
    pub header_hmac_secret: String,
    pub coord_public_url: String,
    pub coord_upstream_url: String,
    pub oauth_redirect_uris: Vec<String>,
    pub auto_register: bool,
    pub allow_forward_auth: bool,
}

pub struct CitadelProvider {
    cfg: CitadelConfig,
    http: reqwest::Client,
}

impl CitadelProvider {
    pub fn new(mut cfg: CitadelConfig) -> AuthResult<Self> {
        if cfg.app_id.trim().is_empty() {
            cfg.app_id = "prismrover".to_string();
        }
        if cfg.app_name.trim().is_empty() {
            cfg.app_name = "PrismRover".to_string();
        }
        cfg.public_url = cfg.public_url.trim().trim_end_matches('/').to_string();
        cfg.internal_url = cfg.internal_url.trim().trim_end_matches('/').to_string();
        if cfg.public_url.is_empty()
            && cfg.internal_url.is_empty()
            && cfg.header_hmac_secret.is_empty()
        {
            return Err(AuthError::Other(
                "citadel auth requires at least one of publicUrl, internalUrl, or headerHmacSecret"
                    .into(),
            ));
        }
        if cfg.oauth_redirect_uris.is_empty() {
            cfg.oauth_redirect_uris = vec![
                "prismrover://auth/callback".to_string(),
                "http://127.0.0.1:14291/auth/callback".to_string(),
            ];
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| AuthError::Other(e.to_string()))?;
        Ok(Self { cfg, http })
    }

    pub fn client_id(&self) -> String {
        format!("cit_app_{}", self.cfg.app_id)
    }

    async fn introspect_token(&self, token: &str) -> AuthResult<Identity> {
        let resp = self
            .http
            .post(format!("{}/internal/v1/auth/introspect", self.cfg.internal_url))
            .header("Authorization", format!("Bearer {}", self.cfg.internal_secret))
            .json(&json!({ "token": token, "app_id": self.cfg.app_id }))
            .send()
            .await
            .map_err(|e| AuthError::Other(format!("citadel introspect: {e}")))?;

        let status = resp.status().as_u16();
        if status == 401 || status == 403 {
            return Err(AuthError::Unauthenticated);
        }
        if !(200..300).contains(&status) {
            return Err(AuthError::Other(format!("citadel introspect HTTP {status}")));
        }
        let parsed: Value = resp
            .json()
            .await
            .map_err(|e| AuthError::Other(format!("decode citadel introspect: {e}")))?;
        let active = parsed.get("active").and_then(Value::as_bool).unwrap_or(false);
        let user = &parsed["user"];
        let uid = user.get("id").and_then(Value::as_str).unwrap_or("");
        if !active || uid.is_empty() {
            return Err(AuthError::Unauthenticated);
        }
        let app_id = parsed.get("app_id").and_then(Value::as_str).unwrap_or("");
        if !app_id.is_empty() && app_id != self.cfg.app_id {
            return Err(AuthError::Forbidden);
        }
        let global_role = user
            .get("global_role")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let allow_login = parsed
            .get("allow_login")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !allow_login && global_role != "super_admin" {
            return Err(AuthError::Forbidden);
        }
        let allow_admin = parsed
            .get("allow_admin")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || global_role == "super_admin";
        let scopes: Vec<String> = parsed
            .get("scopes")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        Ok(Identity {
            user_id: uid.to_string(),
            email: user.get("email").and_then(Value::as_str).unwrap_or("").into(),
            name: user.get("name").and_then(Value::as_str).unwrap_or("").into(),
            global_role,
            app_role: parsed
                .get("app_role")
                .and_then(Value::as_str)
                .unwrap_or("")
                .into(),
            allow_login: true,
            allow_admin,
            permissions: scopes,
            token_kind: parsed
                .get("token_kind")
                .and_then(Value::as_str)
                .unwrap_or("pat")
                .into(),
        })
    }

    async fn fetch_userinfo(&self, token: &str) -> AuthResult<Identity> {
        let resp = self
            .http
            .get(format!("{}/api/v1/oauth/userinfo", self.cfg.public_url))
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
            .map_err(|e| AuthError::Other(format!("citadel userinfo: {e}")))?;
        let status = resp.status().as_u16();
        if status == 401 || status == 403 {
            return Err(AuthError::Unauthenticated);
        }
        if !(200..300).contains(&status) {
            return Err(AuthError::Other(format!("citadel userinfo HTTP {status}")));
        }
        let parsed: Value = resp
            .json()
            .await
            .map_err(|e| AuthError::Other(format!("decode citadel userinfo: {e}")))?;
        let uid = parsed
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| parsed.get("sub").and_then(Value::as_str))
            .unwrap_or("");
        if uid.is_empty() {
            return Err(AuthError::Unauthenticated);
        }
        let global_role = parsed
            .get("global_role")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let allow_admin = parsed
            .get("allow_admin")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || global_role == "super_admin";
        Ok(Identity {
            user_id: uid.to_string(),
            email: parsed
                .get("email")
                .and_then(Value::as_str)
                .unwrap_or("")
                .into(),
            name: parsed
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .into(),
            global_role,
            app_role: parsed
                .get("app_role")
                .and_then(Value::as_str)
                .unwrap_or("")
                .into(),
            allow_login: true,
            allow_admin,
            permissions: Vec::new(),
            token_kind: "oauth".into(),
        })
    }

    pub async fn register_app(&self) -> AuthResult<()> {
        let upstream = if self.cfg.coord_upstream_url.trim().is_empty() {
            "http://127.0.0.1:8092"
        } else {
            self.cfg.coord_upstream_url.trim()
        };
        let payload = json!({
            "app_id": self.cfg.app_id,
            "name": self.cfg.app_name,
            "description": "PrismRover Zero-Log Coordination & Pure-P2P Signaling Node",
            "public_url": self.cfg.coord_public_url,
            "api_origin": self.cfg.coord_public_url,
            "upstream_url": upstream,
            "health_url": format!("{}/healthz", upstream.trim_end_matches('/')),
            "login_policy": "grant_required",
            "registration_policy": "disabled",
            "legacy_token_passthrough": false,
            "public_visible": false,
            "oauth_redirect_uris": self.cfg.oauth_redirect_uris,
            "defined_roles": [
                {
                    "role": "member",
                    "label": "设备成员",
                    "permissions": ["devices:read", "devices:write", "signal:connect"]
                },
                {
                    "role": "admin",
                    "label": "协调节点管理员",
                    "permissions": ["admin:*", "devices:read", "devices:write", "devices:revoke", "tokens:create", "signal:connect"]
                }
            ]
        });
        let resp = self
            .http
            .post(format!("{}/internal/v1/apps/register", self.cfg.internal_url))
            .header("Authorization", format!("Bearer {}", self.cfg.internal_secret))
            .json(&payload)
            .send()
            .await
            .map_err(|e| AuthError::Other(e.to_string()))?;
        if !resp.status().is_success() {
            return Err(AuthError::Other(format!(
                "citadel register HTTP {}",
                resp.status().as_u16()
            )));
        }
        Ok(())
    }
}

impl AuthProvider for CitadelProvider {
    fn name(&self) -> &'static str {
        "citadel"
    }

    fn authenticate_headers<'a>(&'a self, headers: &'a HeaderMap) -> BoxAuthFut<'a, Identity> {
        Box::pin(async move {
            if let Some(tok) = extract_bearer(headers) {
                return self.authenticate_token(&tok).await;
            }
            if self.cfg.allow_forward_auth
                && !self.cfg.header_hmac_secret.is_empty()
                && headers.get("x-citadel-signature").is_some()
            {
                return verify_citadel_forward_auth_v2(
                    headers,
                    &self.cfg.app_id,
                    &self.cfg.header_hmac_secret,
                    Utc::now().timestamp(),
                );
            }
            Err(AuthError::Unauthenticated)
        })
    }

    fn authenticate_token<'a>(&'a self, token: &'a str) -> BoxAuthFut<'a, Identity> {
        Box::pin(async move {
            let tok = token.trim();
            if tok.is_empty() {
                return Err(AuthError::Unauthenticated);
            }
            if !self.cfg.internal_url.is_empty() && !self.cfg.internal_secret.is_empty() {
                return self.introspect_token(tok).await;
            }
            if !self.cfg.public_url.is_empty() {
                return self.fetch_userinfo(tok).await;
            }
            Err(AuthError::Unauthenticated)
        })
    }

    fn authorize_url(&self, state: &str, code_challenge: &str, redirect_uri: &str) -> String {
        let base = if !self.cfg.public_url.is_empty() {
            &self.cfg.public_url
        } else {
            &self.cfg.internal_url
        };
        let qs: String = form_urlencoded::Serializer::new(String::new())
            .append_pair("response_type", "code")
            .append_pair("client_id", &self.client_id())
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("scope", "profile email")
            .append_pair("state", state)
            .append_pair("code_challenge", code_challenge)
            .append_pair("code_challenge_method", "S256")
            .finish();
        format!("{base}/oauth/authorize?{qs}")
    }

    fn exchange_code<'a>(
        &'a self,
        code: &'a str,
        code_verifier: &'a str,
        redirect_uri: &'a str,
    ) -> BoxAuthFut<'a, TokenExchangeResult> {
        Box::pin(async move {
            let (endpoint, use_internal) =
                if !self.cfg.internal_url.is_empty() && !self.cfg.internal_secret.is_empty() {
                    (format!("{}/internal/v1/oauth/token", self.cfg.internal_url), true)
                } else {
                    (format!("{}/oauth/token", self.cfg.public_url), false)
                };
            let mut req = self.http.post(&endpoint).json(&json!({
                "grant_type": "authorization_code",
                "client_id": self.client_id(),
                "code": code,
                "redirect_uri": redirect_uri,
                "code_verifier": code_verifier,
            }));
            if use_internal {
                req = req.header("Authorization", format!("Bearer {}", self.cfg.internal_secret));
            }
            let resp = req
                .send()
                .await
                .map_err(|e| AuthError::Other(format!("citadel token exchange: {e}")))?;
            let status = resp.status().as_u16();
            if status == 401 || status == 400 {
                return Err(AuthError::Unauthenticated);
            }
            if status == 403 {
                return Err(AuthError::Forbidden);
            }
            if !(200..300).contains(&status) {
                return Err(AuthError::Other(format!("citadel exchange HTTP {status}")));
            }
            let parsed: Value = resp
                .json()
                .await
                .map_err(|e| AuthError::Other(format!("decode citadel exchange: {e}")))?;
            let access = parsed
                .get("access_token")
                .and_then(Value::as_str)
                .unwrap_or("");
            let user = &parsed["user"];
            let uid = user.get("id").and_then(Value::as_str).unwrap_or("");
            if access.is_empty() || uid.is_empty() {
                return Err(AuthError::Unauthenticated);
            }
            let global_role = user
                .get("global_role")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let app_grant = &parsed["app_grant"];
            let allow_admin = app_grant
                .get("allow_admin")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || global_role == "super_admin";
            Ok(TokenExchangeResult {
                access_token: access.to_string(),
                refresh_token: parsed
                    .get("refresh_token")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                token_type: parsed
                    .get("token_type")
                    .and_then(Value::as_str)
                    .unwrap_or("Bearer")
                    .into(),
                expires_in: parsed.get("expires_in").and_then(Value::as_i64).unwrap_or(3600),
                identity: Identity {
                    user_id: uid.to_string(),
                    email: user.get("email").and_then(Value::as_str).unwrap_or("").into(),
                    name: user.get("name").and_then(Value::as_str).unwrap_or("").into(),
                    global_role,
                    app_role: app_grant
                        .get("app_role")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into(),
                    allow_login: true,
                    allow_admin,
                    permissions: Vec::new(),
                    token_kind: "oauth".into(),
                },
            })
        })
    }

    fn start(&self) {
        if !self.cfg.auto_register
            || self.cfg.internal_url.is_empty()
            || self.cfg.internal_secret.is_empty()
        {
            return;
        }
        let clone = CitadelProvider {
            cfg: self.cfg.clone(),
            http: self.http.clone(),
        };
        tokio::spawn(async move {
            let mut backoff = Duration::from_secs(1);
            for _ in 0..8 {
                if clone.register_app().await.is_ok() {
                    return;
                }
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        });
    }
}

#[allow(clippy::too_many_arguments)]
pub fn compute_citadel_signature_v2(
    secret: &str,
    ts: &str,
    app_id: &str,
    user_id: &str,
    email: &str,
    name: &str,
    global_role: &str,
    app_role: &str,
    allow_admin: &str,
    perms: &str,
) -> String {
    let payload = format!(
        "v2\n{ts}\n{app_id}\n{user_id}\n{email}\n{name}\n{global_role}\n{app_role}\n{allow_admin}\n{perms}"
    );
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let tag = hmac::sign(&key, payload.as_bytes());
    format!("v2={}", hex::encode(tag.as_ref()))
}

pub fn verify_citadel_forward_auth_v2(
    headers: &HeaderMap,
    expected_app_id: &str,
    hmac_secret: &str,
    now_unix: i64,
) -> AuthResult<Identity> {
    if expected_app_id.is_empty() || hmac_secret.is_empty() {
        return Err(AuthError::Unauthenticated);
    }
    let get = |k: &str| -> String {
        headers
            .get(k)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    let ts_str = get("x-citadel-timestamp");
    let app_id = get("x-citadel-app-id");
    let user_id = get("x-citadel-user-id");
    let email = get("x-citadel-email");
    let name = get("x-citadel-name");
    let global_role = get("x-citadel-global-role");
    let app_role = get("x-citadel-app-role");
    let allow_admin_str = get("x-citadel-allow-admin");
    let perms_str = get("x-citadel-permissions");
    let sig = get("x-citadel-signature");

    if ts_str.is_empty() || app_id.is_empty() || user_id.is_empty() || sig.is_empty() {
        return Err(AuthError::Unauthenticated);
    }
    if app_id != expected_app_id {
        return Err(AuthError::Forbidden);
    }
    if allow_admin_str != "true" && allow_admin_str != "false" {
        return Err(AuthError::InvalidSignature);
    }
    let ts: i64 = ts_str.parse().map_err(|_| AuthError::InvalidSignature)?;
    if (now_unix - ts).abs() > CITADEL_MAX_CLOCK_SKEW_SECONDS {
        return Err(AuthError::ReplayDetected);
    }
    let Some(sig_hex) = sig.strip_prefix("v2=") else {
        return Err(AuthError::InvalidSignature);
    };
    let sig_bytes = hex::decode(sig_hex).map_err(|_| AuthError::InvalidSignature)?;

    let payload = format!(
        "v2\n{ts_str}\n{app_id}\n{user_id}\n{email}\n{name}\n{global_role}\n{app_role}\n{allow_admin_str}\n{perms_str}"
    );
    let key = hmac::Key::new(hmac::HMAC_SHA256, hmac_secret.as_bytes());
    hmac::verify(&key, payload.as_bytes(), &sig_bytes).map_err(|_| AuthError::InvalidSignature)?;

    let permissions = perms_str
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    Ok(Identity {
        user_id,
        email,
        name,
        allow_admin: allow_admin_str == "true" || global_role == "super_admin",
        global_role,
        app_role,
        allow_login: true,
        permissions,
        token_kind: "forward_auth".into(),
    })
}

// ============================================================================
// Generic OIDC / JWKS AuthProvider (RS256, ES256, EdDSA via ring)
// ============================================================================

#[derive(Debug, Clone, Default)]
pub struct OidcConfig {
    pub issuer_url: String,
    pub client_id: String,
    pub audience: String,
    pub admin_role: String,
}

#[derive(Debug, Clone, Deserialize)]
struct OidcDiscovery {
    #[serde(default)]
    authorization_endpoint: String,
    #[serde(default)]
    token_endpoint: String,
    #[serde(default)]
    jwks_uri: String,
}

#[derive(Debug, Clone)]
pub enum JwkKey {
    Rsa { n: Vec<u8>, e: Vec<u8> },
    EcP256 { uncompressed: Vec<u8> },
    Ed25519 { pubkey: Vec<u8> },
}

struct OidcState {
    discovery: Option<OidcDiscovery>,
    keys: HashMap<String, JwkKey>,
    jwks_at: Option<Instant>,
}

pub struct OidcProvider {
    cfg: OidcConfig,
    http: reqwest::Client,
    state: RwLock<OidcState>,
}

impl OidcProvider {
    pub fn new(mut cfg: OidcConfig) -> AuthResult<Self> {
        cfg.issuer_url = cfg.issuer_url.trim().trim_end_matches('/').to_string();
        if cfg.issuer_url.is_empty() {
            return Err(AuthError::Other("oidc issuerUrl is required".into()));
        }
        if cfg.client_id.trim().is_empty() {
            return Err(AuthError::Other("oidc clientId is required".into()));
        }
        if cfg.audience.is_empty() {
            cfg.audience = cfg.client_id.clone();
        }
        if cfg.admin_role.is_empty() {
            cfg.admin_role = "admin".to_string();
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| AuthError::Other(e.to_string()))?;
        Ok(Self {
            cfg,
            http,
            state: RwLock::new(OidcState {
                discovery: None,
                keys: HashMap::new(),
                jwks_at: None,
            }),
        })
    }

    /// Injects preloaded JWKS keys (primarily for deterministic offline tests).
    pub fn set_static_keys(&self, keys: HashMap<String, JwkKey>) {
        let mut st = self.state.write().expect("oidc state lock");
        st.keys = keys;
        st.jwks_at = Some(Instant::now());
    }

    async fn ensure_discovery(&self) -> AuthResult<OidcDiscovery> {
        if let Some(d) = self.state.read().expect("oidc state").discovery.clone() {
            return Ok(d);
        }
        let url = format!("{}/.well-known/openid-configuration", self.cfg.issuer_url);
        let resp = self
            .http
            .get(&url)
            .send()
            .await
            .map_err(|e| AuthError::Other(format!("fetch oidc discovery: {e}")))?;
        if !resp.status().is_success() {
            return Err(AuthError::Other(format!(
                "oidc discovery HTTP {}",
                resp.status().as_u16()
            )));
        }
        let disc: OidcDiscovery = resp
            .json()
            .await
            .map_err(|e| AuthError::Other(e.to_string()))?;
        self.state.write().expect("oidc state").discovery = Some(disc.clone());
        Ok(disc)
    }

    async fn resolve_key(&self, kid: &str) -> AuthResult<JwkKey> {
        {
            let st = self.state.read().expect("oidc state");
            let fresh = st
                .jwks_at
                .is_some_and(|t| t.elapsed() < Duration::from_secs(600));
            if fresh {
                if let Some(k) = st.keys.get(kid) {
                    return Ok(k.clone());
                }
                if kid.is_empty() && st.keys.len() == 1 {
                    if let Some(k) = st.keys.values().next() {
                        return Ok(k.clone());
                    }
                }
            }
        }
        let disc = self.ensure_discovery().await?;
        let resp = self
            .http
            .get(&disc.jwks_uri)
            .send()
            .await
            .map_err(|e| AuthError::Other(format!("fetch jwks: {e}")))?;
        if !resp.status().is_success() {
            return Err(AuthError::Other(format!(
                "jwks HTTP {}",
                resp.status().as_u16()
            )));
        }
        let jwks: Value = resp
            .json()
            .await
            .map_err(|e| AuthError::Other(e.to_string()))?;
        let mut parsed = HashMap::new();
        if let Some(arr) = jwks.get("keys").and_then(Value::as_array) {
            for k in arr {
                let kty = k.get("kty").and_then(Value::as_str).unwrap_or("");
                let key_id = k
                    .get("kid")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                match kty {
                    "RSA" => {
                        let (Ok(n), Ok(e)) = (
                            URL_SAFE_NO_PAD.decode(k.get("n").and_then(Value::as_str).unwrap_or("")),
                            URL_SAFE_NO_PAD.decode(k.get("e").and_then(Value::as_str).unwrap_or("")),
                        ) else {
                            continue;
                        };
                        parsed.insert(key_id, JwkKey::Rsa { n, e });
                    }
                    "EC" if k.get("crv").and_then(Value::as_str) == Some("P-256") => {
                        let (Ok(x), Ok(y)) = (
                            URL_SAFE_NO_PAD.decode(k.get("x").and_then(Value::as_str).unwrap_or("")),
                            URL_SAFE_NO_PAD.decode(k.get("y").and_then(Value::as_str).unwrap_or("")),
                        ) else {
                            continue;
                        };
                        let mut uncompressed = Vec::with_capacity(1 + x.len() + y.len());
                        uncompressed.push(0x04);
                        uncompressed.extend_from_slice(&x);
                        uncompressed.extend_from_slice(&y);
                        parsed.insert(key_id, JwkKey::EcP256 { uncompressed });
                    }
                    "OKP" if k.get("crv").and_then(Value::as_str) == Some("Ed25519") => {
                        if let Ok(x) =
                            URL_SAFE_NO_PAD.decode(k.get("x").and_then(Value::as_str).unwrap_or(""))
                        {
                            if x.len() == 32 {
                                parsed.insert(key_id, JwkKey::Ed25519 { pubkey: x });
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        let mut st = self.state.write().expect("oidc state");
        st.keys = parsed;
        st.jwks_at = Some(Instant::now());
        if let Some(k) = st.keys.get(kid) {
            return Ok(k.clone());
        }
        if kid.is_empty() && st.keys.len() == 1 {
            if let Some(k) = st.keys.values().next() {
                return Ok(k.clone());
            }
        }
        Err(AuthError::InvalidSignature)
    }
}

impl AuthProvider for OidcProvider {
    fn name(&self) -> &'static str {
        "oidc"
    }

    fn authenticate_headers<'a>(&'a self, headers: &'a HeaderMap) -> BoxAuthFut<'a, Identity> {
        Box::pin(async move {
            let tok = extract_bearer(headers).ok_or(AuthError::Unauthenticated)?;
            self.authenticate_token(&tok).await
        })
    }

    fn authenticate_token<'a>(&'a self, raw_jwt: &'a str) -> BoxAuthFut<'a, Identity> {
        Box::pin(async move {
            let parts: Vec<&str> = raw_jwt.trim().split('.').collect();
            if parts.len() != 3 {
                return Err(AuthError::Unauthenticated);
            }
            let hdr_bytes = URL_SAFE_NO_PAD
                .decode(parts[0])
                .map_err(|_| AuthError::Unauthenticated)?;
            let payload_bytes = URL_SAFE_NO_PAD
                .decode(parts[1])
                .map_err(|_| AuthError::Unauthenticated)?;
            let sig_bytes = URL_SAFE_NO_PAD
                .decode(parts[2])
                .map_err(|_| AuthError::Unauthenticated)?;

            let hdr: Value =
                serde_json::from_slice(&hdr_bytes).map_err(|_| AuthError::InvalidSignature)?;
            let alg = hdr.get("alg").and_then(Value::as_str).unwrap_or("");
            let kid = hdr.get("kid").and_then(Value::as_str).unwrap_or("");

            let key = self.resolve_key(kid).await?;
            let signing_input = format!("{}.{}", parts[0], parts[1]);
            verify_jwt_signature(alg, &key, signing_input.as_bytes(), &sig_bytes)?;

            let claims: Value =
                serde_json::from_slice(&payload_bytes).map_err(|_| AuthError::InvalidSignature)?;
            let sub = claims.get("sub").and_then(Value::as_str).unwrap_or("");
            if sub.is_empty() {
                return Err(AuthError::Unauthenticated);
            }
            let iss = claims
                .get("iss")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if iss.is_empty() || iss.trim_end_matches('/') != self.cfg.issuer_url {
                return Err(AuthError::InvalidSignature);
            }
            let now = Utc::now().timestamp();
            let Some(exp) = claims.get("exp").and_then(Value::as_i64).filter(|&e| e > 0) else {
                return Err(AuthError::Unauthenticated);
            };
            if now >= exp + 30 {
                return Err(AuthError::Unauthenticated);
            }
            if let Some(nbf) = claims.get("nbf").and_then(Value::as_i64) {
                if nbf > 0 && now + 30 < nbf {
                    return Err(AuthError::Unauthenticated);
                }
            }
            if !self.cfg.audience.is_empty() {
                let Some(aud) = claims.get("aud") else {
                    return Err(AuthError::Forbidden);
                };
                if !aud_contains(aud, &self.cfg.audience) {
                    return Err(AuthError::Forbidden);
                }
            }

            let role = claims
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mut is_admin = role.eq_ignore_ascii_case(&self.cfg.admin_role);
            for field in ["roles", "groups"] {
                if let Some(arr) = claims.get(field).and_then(Value::as_array) {
                    if arr.iter().any(|v| {
                        v.as_str()
                            .is_some_and(|s| s.eq_ignore_ascii_case(&self.cfg.admin_role))
                    }) {
                        is_admin = true;
                    }
                }
            }

            Ok(Identity {
                user_id: sub.to_string(),
                email: claims
                    .get("email")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                name: claims
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                global_role: role.clone(),
                app_role: role,
                allow_login: true,
                allow_admin: is_admin,
                permissions: Vec::new(),
                token_kind: "oidc".into(),
            })
        })
    }

    fn authorize_url(&self, state: &str, code_challenge: &str, redirect_uri: &str) -> String {
        let ep = self
            .state
            .read()
            .expect("oidc state")
            .discovery
            .as_ref()
            .map(|d| d.authorization_endpoint.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("{}/authorize", self.cfg.issuer_url));
        let qs: String = form_urlencoded::Serializer::new(String::new())
            .append_pair("response_type", "code")
            .append_pair("client_id", &self.cfg.client_id)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("scope", "openid profile email")
            .append_pair("state", state)
            .append_pair("code_challenge", code_challenge)
            .append_pair("code_challenge_method", "S256")
            .finish();
        format!("{ep}?{qs}")
    }

    fn exchange_code<'a>(
        &'a self,
        code: &'a str,
        code_verifier: &'a str,
        redirect_uri: &'a str,
    ) -> BoxAuthFut<'a, TokenExchangeResult> {
        Box::pin(async move {
            let disc = self.ensure_discovery().await?;
            let resp = self
                .http
                .post(&disc.token_endpoint)
                .form(&[
                    ("grant_type", "authorization_code"),
                    ("client_id", self.cfg.client_id.as_str()),
                    ("code", code),
                    ("redirect_uri", redirect_uri),
                    ("code_verifier", code_verifier),
                ])
                .send()
                .await
                .map_err(|e| AuthError::Other(e.to_string()))?;
            if !resp.status().is_success() {
                return Err(AuthError::Unauthenticated);
            }
            let parsed: Value = resp
                .json()
                .await
                .map_err(|e| AuthError::Other(e.to_string()))?;
            let jwt = parsed
                .get("id_token")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| parsed.get("access_token").and_then(Value::as_str))
                .unwrap_or("");
            let ident = self.authenticate_token(jwt).await?;
            Ok(TokenExchangeResult {
                access_token: jwt.to_string(),
                refresh_token: parsed
                    .get("refresh_token")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                token_type: parsed
                    .get("token_type")
                    .and_then(Value::as_str)
                    .unwrap_or("Bearer")
                    .into(),
                expires_in: parsed.get("expires_in").and_then(Value::as_i64).unwrap_or(3600),
                identity: ident,
            })
        })
    }
}

fn verify_jwt_signature(alg: &str, key: &JwkKey, input: &[u8], sig: &[u8]) -> AuthResult<()> {
    match (alg, key) {
        ("RS256", JwkKey::Rsa { n, e }) => {
            let pk = signature::RsaPublicKeyComponents { n, e };
            pk.verify(&signature::RSA_PKCS1_2048_8192_SHA256, input, sig)
                .map_err(|_| AuthError::InvalidSignature)
        }
        ("ES256", JwkKey::EcP256 { uncompressed }) => {
            let pk = signature::UnparsedPublicKey::new(
                &signature::ECDSA_P256_SHA256_FIXED,
                uncompressed,
            );
            pk.verify(input, sig).map_err(|_| AuthError::InvalidSignature)
        }
        ("EdDSA", JwkKey::Ed25519 { pubkey }) => {
            let pk = signature::UnparsedPublicKey::new(&signature::ED25519, pubkey);
            pk.verify(input, sig).map_err(|_| AuthError::InvalidSignature)
        }
        _ => Err(AuthError::InvalidSignature),
    }
}

fn aud_contains(aud: &Value, want: &str) -> bool {
    match aud {
        Value::String(s) => s == want,
        Value::Array(arr) => arr.iter().any(|v| v.as_str() == Some(want)),
        _ => false,
    }
}
