use super::{sha256_file, PlatformError, Scope, Service};
use crate::{Host, Product, Profile, Tool};
use serde_json::{json, Map};
use std::{fs, os::unix::fs::PermissionsExt, sync::Arc, time::Duration};

// C07: use a real verified stdio worker and advance the host clock only
// after the worker has acknowledged the invocation. No live BI deployment.
#[tokio::test]
async fn registered_bi_tool_uses_the_same_55_second_deadline_and_method_without_retry() {
    let root = tempfile::tempdir().unwrap();
    let executable = root.path().join("fixture_query");
    fs::write(
        &executable,
        r#"#!/usr/bin/env python3
import os, sys, json, time
from pathlib import Path
for line in sys.stdin:
    msg=json.loads(line)
    params=msg["params"]
    if msg["method"]=="initialize":
        assert params["version"]==1
        assert os.path.samefile(params["dataDir"],os.getcwd())
        assert params["workspace"]=="wt-sales"
        out={"version":1}
    else:
        assert set(params)=={"args","context","thread"}
        with open("calls","a") as f:
            f.write(msg["method"]+"\n")
        while not Path("complete").exists():
            time.sleep(.005)
        Path("complete").unlink()
        out={"method":msg["method"]}
    print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":out}),flush=True)
"#,
    )
    .unwrap();
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
    let tool = Tool {
        id: "bi.query".into(),
        permission: "bi.sql.execute".into(),
        risk: "read".into(),
        agent: true,
        ui: true,
        service: "bi.engine".into(),
        method: "query".into(),
        timeout_sec: 55,
        parameters: serde_json::from_value(json!({"type":"object"})).unwrap(),
        ..Default::default()
    };
    let product = Product {
        product_id: "prism-rover".into(),
        tools: vec![tool],
        services: vec![Service {
            id: "bi.engine".into(),
            binary: "fixture_query".into(),
            sha256: sha256_file(&executable).unwrap(),
            protocol: "rpc1".into(),
        }],
        ..Default::default()
    };
    let host = Arc::new(
        Host::new_with_binary_dir(product, root.path().join("data"), Some(root.path().into()))
            .unwrap(),
    );
    let ui = host.registry.lookup("bi.query").unwrap();
    let agent = host
        .registry
        .list_for_profile(&Profile {
            tools: vec!["bi.query".into()],
            ..Default::default()
        })
        .pop()
        .unwrap();
    for missing in ["bi", "bi.engine", "other.query", "bi.query.more"] {
        assert!(host.registry.lookup(missing).is_none());
    }
    for (i, mut tool) in [ui, agent].into_iter().enumerate() {
        let scope = Scope {
            workspace: "wt-sales".into(),
            root: root.path().to_string_lossy().into_owned(),
            thread: "sales".into(),
            context: None,
        };
        let data = host.resolve_data_dir("bi.engine", &scope, None).unwrap();
        // Only the registry can supply the service, method and time budget.
        tool.timeout_sec = if i == 0 { 1 } else { 60 };
        tool.method = "overridden".into();
        tool.service = "bi".into();
        let executor = host.clone();
        let call = tokio::spawn(async move {
            executor
                .execute(&scope, &tool, &Map::new(), |registered| {
                    assert_eq!(registered.timeout_sec, 55);
                    assert_eq!(registered.service, "bi.engine");
                    assert_eq!(registered.method, "query");
                    async { Ok(()) }
                })
                .await
        });
        let expected = "query\n".repeat(i + 1);
        let trace = data.join("calls");
        tokio::time::timeout(Duration::from_secs(5), async {
            while fs::read_to_string(&trace).unwrap_or_default() != expected {
                assert!(
                    !call.is_finished(),
                    "worker failed before reading the request"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(53)).await;
        tokio::task::yield_now().await;
        assert!(!call.is_finished(), "manifest permits a long request");
        if i == 0 {
            tokio::time::resume();
            fs::write(data.join("complete"), "").unwrap();
            assert_eq!(call.await.unwrap().unwrap()["method"], "query");
        } else {
            tokio::time::advance(Duration::from_secs(3)).await;
            tokio::time::resume();
            let result = tokio::time::timeout(Duration::from_secs(1), call)
                .await
                .unwrap()
                .unwrap();
            assert!(matches!(result, Err(PlatformError::Timeout)));
        }
        assert_eq!(fs::read_to_string(&trace).unwrap(), expected);
    }
    host.close().await;
}
