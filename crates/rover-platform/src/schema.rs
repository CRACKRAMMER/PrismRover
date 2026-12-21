//! Lightweight, zero-dependency JSON Schema validator supporting the Draft-07 /
//! 2020-12 subset used by Platform 1.4 and MCP tool declarations.

use regex::Regex;
use serde_json::Value;

#[derive(Debug, Clone)]
pub struct CompiledSchema {
    root: Value,
}

impl CompiledSchema {
    pub fn compile(schema: &Value) -> Result<Self, String> {
        validate_schema_structure(schema)?;
        Ok(Self {
            root: schema.clone(),
        })
    }

    pub fn validate(&self, instance: &Value) -> Result<(), String> {
        validate_value(&self.root, instance, "$")
    }
}

fn validate_schema_structure(schema: &Value) -> Result<(), String> {
    let Some(obj) = schema.as_object() else {
        return if schema.is_boolean() {
            Ok(())
        } else {
            Err("schema must be an object or boolean".to_string())
        };
    };
    if let Some(pat) = obj.get("pattern") {
        let s = pat
            .as_str()
            .ok_or_else(|| "schema pattern must be a string".to_string())?;
        Regex::new(s).map_err(|e| format!("invalid schema regex pattern: {e}"))?;
    }
    if let Some(props) = obj.get("properties").and_then(Value::as_object) {
        for sub in props.values() {
            validate_schema_structure(sub)?;
        }
    }
    if let Some(items) = obj.get("items") {
        validate_schema_structure(items)?;
    }
    if let Some(add) = obj.get("additionalProperties") {
        validate_schema_structure(add)?;
    }
    for kw in ["anyOf", "oneOf", "allOf"] {
        if let Some(arr) = obj.get(kw).and_then(Value::as_array) {
            for sub in arr {
                validate_schema_structure(sub)?;
            }
        }
    }
    Ok(())
}

fn validate_value(schema: &Value, instance: &Value, path: &str) -> Result<(), String> {
    if let Some(b) = schema.as_bool() {
        return if b {
            Ok(())
        } else {
            Err(format!("{path}: disallowed by false schema"))
        };
    }
    let Some(obj) = schema.as_object() else {
        return Ok(());
    };

    if let Some(expected_type) = obj.get("type") {
        if !matches_type(expected_type, instance) {
            return Err(format!("{path}: type mismatch"));
        }
    }

    if let Some(c) = obj.get("const") {
        if instance != c {
            return Err(format!("{path}: does not match const"));
        }
    }

    if let Some(en) = obj.get("enum").and_then(Value::as_array) {
        if !en.iter().any(|candidate| candidate == instance) {
            return Err(format!("{path}: value not in enum"));
        }
    }

    if let Some(s) = instance.as_str() {
        let chars = s.chars().count();
        if let Some(min) = obj.get("minLength").and_then(Value::as_u64) {
            if (chars as u64) < min {
                return Err(format!("{path}: shorter than minLength {min}"));
            }
        }
        if let Some(max) = obj.get("maxLength").and_then(Value::as_u64) {
            if (chars as u64) > max {
                return Err(format!("{path}: longer than maxLength {max}"));
            }
        }
        if let Some(pat) = obj.get("pattern").and_then(Value::as_str) {
            let re = Regex::new(pat).map_err(|e| e.to_string())?;
            if !re.is_match(s) {
                return Err(format!("{path}: does not match pattern"));
            }
        }
    }

    if let Some(n) = instance.as_f64() {
        if let Some(min) = obj.get("minimum").and_then(Value::as_f64) {
            if n < min {
                return Err(format!("{path}: below minimum {min}"));
            }
        }
        if let Some(max) = obj.get("maximum").and_then(Value::as_f64) {
            if n > max {
                return Err(format!("{path}: above maximum {max}"));
            }
        }
        if let Some(min) = obj.get("exclusiveMinimum").and_then(Value::as_f64) {
            if n <= min {
                return Err(format!("{path}: must be > {min}"));
            }
        }
        if let Some(max) = obj.get("exclusiveMaximum").and_then(Value::as_f64) {
            if n >= max {
                return Err(format!("{path}: must be < {max}"));
            }
        }
    }

    if let Some(arr) = instance.as_array() {
        if let Some(min) = obj.get("minItems").and_then(Value::as_u64) {
            if (arr.len() as u64) < min {
                return Err(format!("{path}: fewer than minItems {min}"));
            }
        }
        if let Some(max) = obj.get("maxItems").and_then(Value::as_u64) {
            if (arr.len() as u64) > max {
                return Err(format!("{path}: more than maxItems {max}"));
            }
        }
        if let Some(item_schema) = obj.get("items") {
            for (i, item) in arr.iter().enumerate() {
                validate_value(item_schema, item, &format!("{path}[{i}]"))?;
            }
        }
    }

    if let Some(map) = instance.as_object() {
        if let Some(reqs) = obj.get("required").and_then(Value::as_array) {
            for req in reqs {
                if let Some(key) = req.as_str() {
                    if !map.contains_key(key) {
                        return Err(format!("{path}: missing required property '{key}'"));
                    }
                }
            }
        }
        let props = obj.get("properties").and_then(Value::as_object);
        let add_props = obj.get("additionalProperties");
        for (k, v) in map {
            if let Some(sub) = props.and_then(|p| p.get(k)) {
                validate_value(sub, v, &format!("{path}.{k}"))?;
            } else if let Some(add_schema) = add_props {
                validate_value(add_schema, v, &format!("{path}.{k}"))?;
            }
        }
    }

    if let Some(all_of) = obj.get("allOf").and_then(Value::as_array) {
        for sub in all_of {
            validate_value(sub, instance, path)?;
        }
    }
    if let Some(any_of) = obj.get("anyOf").and_then(Value::as_array) {
        if !any_of.iter().any(|sub| validate_value(sub, instance, path).is_ok()) {
            return Err(format!("{path}: did not match anyOf"));
        }
    }
    if let Some(one_of) = obj.get("oneOf").and_then(Value::as_array) {
        let count = one_of
            .iter()
            .filter(|sub| validate_value(sub, instance, path).is_ok())
            .count();
        if count != 1 {
            return Err(format!("{path}: matched {count} schemas in oneOf"));
        }
    }

    Ok(())
}

fn matches_type(expected: &Value, instance: &Value) -> bool {
    if let Some(s) = expected.as_str() {
        return matches_single_type(s, instance);
    }
    if let Some(arr) = expected.as_array() {
        return arr
            .iter()
            .filter_map(Value::as_str)
            .any(|t| matches_single_type(t, instance));
    }
    true
}

fn matches_single_type(t: &str, v: &Value) -> bool {
    match t {
        "object" => v.is_object(),
        "array" => v.is_array(),
        "string" => v.is_string(),
        "boolean" => v.is_boolean(),
        "null" => v.is_null(),
        "number" => v.is_number(),
        "integer" => {
            v.is_i64()
                || v.is_u64()
                || v.as_f64()
                    .map(|f| f.is_finite() && f.fract() == 0.0)
                    .unwrap_or(false)
        }
        _ => false,
    }
}
