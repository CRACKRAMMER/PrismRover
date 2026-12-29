use super::*;
use tempfile::tempdir;

fn input(id: &str, command: &str) -> UpsertManagedMcpServerInput {
    UpsertManagedMcpServerInput {
        id: id.into(),
        name: "Totals".into(),
        transport: "stdio".into(),
        command: command.into(),
        ..Default::default()
    }
}

fn protected() -> UpsertManagedMcpServerInput {
    let mut srv = input("one", "original");
    srv.secret_env
        .insert("KEY".into(), "local-fixture-only".into());
    srv
}

#[test]
fn damaged_mcp_pairs_cannot_be_loaded_reassigned_or_overwritten() {
    for which in ["metadata", "secrets", "newer", "orphan", "missing"] {
        let dir = tempdir().unwrap();
        let first = McpRegistry::open(dir.path());
        first.upsert(protected()).unwrap();
        let reg = first.registry_path();
        let sec = first.secrets_path();
        match which {
            "metadata" => std::fs::write(reg, "{").unwrap(),
            "secrets" => std::fs::write(sec, "{").unwrap(),
            "newer" => {
                let mut data: Value = serde_json::from_slice(&std::fs::read(reg).unwrap()).unwrap();
                data["version"] = json!(MCP_REGISTRY_VERSION + 1);
                std::fs::write(reg, serde_json::to_vec(&data).unwrap()).unwrap();
            }
            "orphan" => std::fs::remove_file(reg).unwrap(),
            _ => std::fs::remove_file(sec).unwrap(),
        };
        let before = (std::fs::read(reg).ok(), std::fs::read(sec).ok());
        let reopened = McpRegistry::open(dir.path());
        assert!(reopened.list(None).is_empty(), "{which}");
        assert!(reopened.launch_spec_for("one").is_err(), "{which}");
        assert!(
            reopened.upsert(input("one", "replacement")).is_err(),
            "{which}"
        );
        assert!(reopened.delete("one").is_err(), "{which}");
        assert!(first.delete("one").is_err(), "{which}");
        assert!(before == (std::fs::read(reg).ok(), std::fs::read(sec).ok()));
    }
}

#[test]
fn interrupted_mcp_endpoint_change_never_pairs_new_credentials_with_old_service() {
    let dir = tempdir().unwrap();
    let first = McpRegistry::open(dir.path());
    first.upsert(protected()).unwrap();
    let reg = first.registry_path();
    let sec = first.secrets_path();
    let old_reg = std::fs::read(reg).unwrap();
    let old_sec = std::fs::read(sec).unwrap();
    let mut second = protected();
    second.command = "replacement".into();
    second
        .secret_env
        .insert("KEY".into(), "another-fixture".into());
    first.upsert(second).unwrap();
    let new_reg = std::fs::read(reg).unwrap();
    std::fs::write(reg, old_reg).unwrap();
    assert!(McpRegistry::open(dir.path())
        .launch_spec_for("one")
        .is_err());
    std::fs::write(reg, new_reg).unwrap();
    std::fs::write(sec, old_sec).unwrap();
    assert!(McpRegistry::open(dir.path())
        .launch_spec_for("one")
        .is_err());
}

#[test]
fn concurrent_mcp_registry_writers_preserve_the_newer_configuration() {
    let dir = tempdir().unwrap();
    let first = McpRegistry::open(dir.path());
    let other = McpRegistry::open(dir.path());
    first.upsert(protected()).unwrap();
    assert!(other.upsert(input("two", "second")).is_err());
    assert!(McpRegistry::open(dir.path()).get("one").is_some());
}
