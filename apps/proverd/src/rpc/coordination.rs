//! Project the optional coordinator's wire payloads onto local-owner RPCs.
//! The expected URL is an equality guard, never a routing instruction.
use rover_protocol::RpcError;
use serde_json::{json, Value};

pub(super) fn check_endpoint(raw: &Value, endpoint: &str) -> Result<(), RpcError> {
    if raw
        .get("expectedCoordinator")
        .is_some_and(|v| v.as_str() != Some(endpoint))
    {
        return Err(RpcError::conflict("coordinator changed"));
    }
    Ok(())
}

pub(super) fn directory(mut response: Value, endpoint: &str) -> Result<Value, RpcError> {
    let mut devices = response["devices"].take();
    let items = devices
        .as_array_mut()
        .ok_or_else(|| RpcError::internal("invalid coordinator directory"))?;
    for device in items {
        let fields = device
            .as_object_mut()
            .ok_or_else(|| RpcError::internal("invalid coordinator device"))?;
        if !fields
            .get("deviceId")
            .and_then(Value::as_str)
            .is_some_and(rover_protocol::coord_endpoint::valid_device_id)
        {
            return Err(RpcError::internal("invalid coordinator device"));
        }
        fields.retain(|key, _| {
            matches!(
                key.as_str(),
                "deviceId"
                    | "ownerSub"
                    | "alias"
                    | "role"
                    | "ed25519Pubkey"
                    | "dtlsFingerprint"
                    | "dtlsExpiresAt"
                    | "advertisedEndpoints"
                    | "lastSeenAt"
                    | "revoked"
            )
        });
    }
    Ok(json!({"devices":devices,"coordinator":endpoint}))
}

pub(super) fn token_request(raw: &Value) -> Result<Value, RpcError> {
    let role = match raw.get("role") {
        None => "host",
        Some(v) => v
            .as_str()
            .filter(|x| matches!(*x, "host" | "client"))
            .ok_or_else(|| RpcError::invalid_params("invalid pairing role"))?,
    };
    let ttl = match raw.get("ttlSeconds") {
        None => 300,
        Some(v) => v
            .as_u64()
            .filter(|n| (1..=1800).contains(n))
            .ok_or_else(|| RpcError::invalid_params("invalid pairing lifetime"))?,
    };
    Ok(json!({"role":role,"ttlSeconds":ttl}))
}

pub(super) fn token_response(raw: Value, expected: &Value) -> Result<Value, RpcError> {
    let item = raw.get("pairingToken").unwrap_or(&raw);
    let invalid = || RpcError::internal("invalid coordinator pairing response");
    let token = item["token"]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 1024 && v.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or_else(invalid)?;
    let expires = item["expiresAt"]
        .as_str()
        .filter(|v| chrono::DateTime::parse_from_rfc3339(v).is_ok())
        .ok_or_else(invalid)?;
    if &item["role"] != expected {
        return Err(invalid());
    }
    Ok(json!({"pairingToken":{"token":token,"role":expected,"expiresAt":expires}}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_coordinator_responses_without_exporting_admin_or_wakeup_data() {
        let endpoint = "https://coordinator.invalid";
        let raw = json!({"expectedCoordinator":endpoint,"role":"client","ownerSub":"ignored","text":"omit"});
        assert!(check_endpoint(&raw, endpoint).is_ok());
        assert!(check_endpoint(&raw, "https://other.invalid").is_err());
        assert_eq!(
            token_request(&raw).unwrap(),
            json!({"role":"client","ttlSeconds":300})
        );
        assert!(token_request(&json!({"role":"admin"})).is_err());
        let item = json!({"token":"test-only","role":"client","expiresAt":"2025-01-01T00:00:00Z","ownerSub":"omit"});
        let direct = token_response(item.clone(), &json!("client")).unwrap();
        assert_eq!(direct["pairingToken"]["role"], "client");
        assert!(direct["pairingToken"].get("ownerSub").is_none());
        assert!(token_response(item, &json!("host")).is_err());
        assert_eq!(
            token_response(direct.clone(), &json!("client")).unwrap(),
            direct
        );
        let view = directory(
            json!({"devices":[{"deviceId":"test","pushEndpoint":"omit"}]}),
            endpoint,
        )
        .unwrap();
        assert!(view["devices"][0].get("pushEndpoint").is_none());
        assert_eq!(view["coordinator"], endpoint);
        assert!(directory(Value::Null, endpoint).is_err());
    }
}
