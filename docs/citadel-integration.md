# Integrating `prover-coord` with Citadel (or Generic OIDC)

`prover-coord` strictly separates **control-plane identity & signaling** from the **zero-relay data plane**. It never handles source code, Git diffs, PTY streams, SSH credentials, or agent prompts.

---

## 1. Citadel Native Integration (Recommended)

`prover-coord` includes a native Citadel adapter (`crates/rover-coord-core/src/lib.rs`) implementing all four Citadel authentication surfaces:

| Surface | Endpoint / Headers | Usage |
| :--- | :--- | :--- |
| **Startup Auto-Registration** | `POST /internal/v1/apps/register` (`Authorization: Bearer $CITADEL_INTERNAL_SECRET`) | Non-blocking background registration of `app_id=prismrover` (`client_id=cit_app_prismrover`) and OAuth redirect URIs |
| **OAuth2 Authorization Code + PKCE (`S256`)** | `GET /oauth/authorize` + `POST /api/v1/oauth/token` (or `/internal/v1/oauth/token`) | Tauri desktop/Android sign-in (`prismrover://auth/callback`) and `prover login` loopback callback (`http://127.0.0.1:14291/auth/callback`) |
| **Opaque Token Introspection** | `POST /internal/v1/auth/introspect` (fallback `GET /api/v1/oauth/userinfo`) | Validates `cit_at_*` OAuth tokens and `cit_pat_*` Personal Access Tokens for headless hosts |
| **ForwardAuth v2 HMAC-SHA256** | `X-Citadel-*` headers + `X-Citadel-Signature: v2=<hex>` (`±60s` anti-replay) | Optional reverse-proxy identity verification |

### Required Runtime Secrets (`/etc/prism-rover/prover-coord.env`, `chmod 0600`)

```bash
CITADEL_PUBLIC_URL="https://auth.example.com"
CITADEL_INTERNAL_URL="http://127.0.0.1:8082"
CITADEL_INTERNAL_SECRET="replace-with-citadel-internal-secret"
CITADEL_HEADER_HMAC_SECRET="replace-with-citadel-forward-auth-hmac-secret"
PROVER_COORD_SIGNALING_URL="wss://coord.example.com/ws/signal"
PROVER_COORD_PUBLIC_STUN="stun.example.com:3478"
```

Never commit real domains, secrets, or keys to the repository.

### Dual-Authenticated Embedded Admin API

`prover-coord` exposes **zero standalone public Admin HTML pages**. Instead, PrismRover's built-in **Settings → Citadel & Coord** drawer calls `/api/v1/admin/*` protected by **dual authentication**:

1. Valid Citadel identity with `allow_admin == true` (or `super_admin` / app `admin` role); **and**
2. Valid Ed25519 device signature headers (`X-Prover-Device-ID`, `X-Prover-Timestamp`, `X-Prover-Signature`) from a non-revoked device belonging to that exact `owner_sub`.

### Local VPS Administration via Unix Domain Socket

Operators with SSH access to the VPS can manage `prover-coord` directly without any HTTP credentials over the `0600` local socket (`/run/prism-rover/prover-coord.sock`):

```bash
# View non-PII status (online peers, STUN served/dropped, TURN=false)
prover-coord status

# List registered devices (or filter by owner_sub)
prover-coord device list
prover-coord device list --owner usr_12345

# Create a 5-minute single-use pairing token for a headless host
prover-coord token create --owner usr_12345 --role host --ttl 300

# Immediately revoke a lost device and sever its active /ws/signal WebSocket
prover-coord device revoke dev_abc12345
```

---

## 2. Generic OIDC / JWKS Mode (Standalone Open-Source Deployment)

If you do not run Citadel, switch `authMode: "oidc"` in `prover-coord.yaml`:

```yaml
authMode: "oidc"
oidc:
  issuerUrl: "https://idp.example.com"
  clientId: "prismrover"
  audience: "prismrover"
  adminRole: "admin"
```

`crates/rover-coord-core` discovers `.well-known/openid-configuration`, caches JWKS keys, enforces strict `iss` / `exp` / `aud` claim checks, verifies `RS256` / `ES256` / `EdDSA` JWT signatures locally, and supports OAuth2 PKCE code exchange.

---

## 3. Critical Network & Firewall Checklist

1. **TCP 443 (`coord.example.com`)**: Proxied by Nginx (`docs/deploy/nginx-prover-coord.conf`) or Caddy (`docs/deploy/Caddyfile.coord`) to `127.0.0.1:8092` with access logs **disabled**.
2. **UDP 3478 (`stun.example.com`)**: Must point directly to the VPS public IP (DNS-only / grey-cloud, **never** proxied by Cloudflare Tunnel or Nginx UDP) and open `UDP 3478` in your VPS firewall / cloud security group:
   ```bash
   # Example: UFW
   sudo ufw allow 3478/udp comment "PrismRover direct UDP STUN (No-TURN)"
   ```
3. **Zero-TURN Fail-Closed**: `prover-coord` handles RFC 5389 STUN Binding Requests only and unconditionally drops TURN `Allocate` / relay packets.
