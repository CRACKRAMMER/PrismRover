//! Peer catalogs are for selection only. Never forward launch configs, paths,
//! credentials, or newly added host fields by default, even through loopback.
use rover_protocol::{ApiProfile, ProviderInstance};
use serde_json::{json, Value};

pub(super) fn profiles(rows: Vec<ApiProfile>, owner: bool) -> Value {
    if owner {
        return json!(rows);
    }
    let mut result = json!(rows);
    if let Some(items) = result.as_array_mut() {
        for row in items {
            if let Some(fields) = row.as_object_mut() {
                fields.retain(|key, _| {
                    matches!(
                        key.as_str(),
                        "id" | "name"
                            | "protocol"
                            | "model"
                            | "contextWindow"
                            | "maxTokens"
                            | "hasApiKey"
                            | "cliPassthrough"
                            | "inputPricePerMtok"
                            | "cachedInputPricePerMtok"
                            | "outputPricePerMtok"
                            | "priceMultiplier"
                            | "createdAt"
                            | "updatedAt"
                    )
                });
                fields.insert("baseUrl".into(), json!(""));
                fields.insert("apiKeyMasked".into(), json!(""));
            }
        }
    }
    result
}

pub(super) fn instances(rows: Vec<ProviderInstance>, owner: bool) -> Value {
    if owner {
        return json!(rows);
    }
    let safe: Vec<_> = rows
        .into_iter()
        .map(|row| ProviderInstance {
            id: row.id,
            driver: row.driver,
            name: row.name,
            enabled: row.enabled,
            api_profile_id: row.api_profile_id,
            accent_color: row.accent_color,
            default_model: row.default_model,
            custom_models: row.custom_models,
            created_at: row.created_at,
            updated_at: row.updated_at,
            ..Default::default()
        })
        .collect();
    json!(safe)
}

pub(super) fn providers(mut rows: Vec<Value>, owner: bool) -> Vec<Value> {
    if !owner {
        rows.retain_mut(|row| {
            let Some(fields) = row.as_object_mut() else {
                return false;
            };
            fields.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "id" | "label"
                        | "name"
                        | "protocol"
                        | "kind"
                        | "available"
                        | "custom"
                        | "supportsModel"
                        | "supportsPolicy"
                        | "supportsMcp"
                        | "supportsRawCli"
                        | "supportsNativeCompact"
                        | "defaultModel"
                        | "reasoningEfforts"
                )
            });
            true
        });
    }
    rows
}
