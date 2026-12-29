use super::*;
use crate::access::ClientRole;
use std::sync::atomic::AtomicUsize;

fn device(id: &str) -> Arc<ClientConn> {
    ClientConn::new(id.into(), true, ClientRole::LocalOwner).0
}

async fn fixture() -> (Arc<EngineBridge>, Arc<AtomicUsize>) {
    let bridge = EngineBridge::new();
    bridge.set_subject_lookup(Arc::new(|id| {
        matches!(id, "alpha" | "beta").then(|| ("wt".into(), format!("dest-{id}")))
    }));
    let (engine, mut rx) = ClientConn::new("local-core".into(), true, ClientRole::LocalOwner);
    assert!(bridge
        .register_generation(engine.clone(), 99)
        .await
        .unwrap());
    let calls = Arc::new(AtomicUsize::new(0));
    let cl = bridge.clone();
    let n = calls.clone();
    tokio::spawn(async move {
        while let Some(packet) = rx.recv().await {
            let msg: Value = serde_json::from_str(&packet).unwrap();
            if msg["method"] != "core.request" {
                break;
            }
            let id = msg["params"]["id"].as_u64().unwrap();
            let action = &msg["params"]["action"];
            if action["op"] != "privacy_check" { n.fetch_add(1, Ordering::SeqCst); }
            let result = json!({"privacyVerified":action["op"]=="privacy_check","guarded":action["guardAgent"]==true,"text":"page excerpt","title":"Example","url":"http://127.0.0.1/",
                "logs":["local"],"imageBase64":"preview","sensitive":action["url"]=="http://localhost/private"});
            assert!(
                cl.handle_reply(
                    &engine,
                    CoreReplyPayload {
                        id,
                        result: result.as_object().unwrap().clone(),
                        error: String::new()
                    }
                )
                .await
            );
        }
    });
    (bridge, calls)
}

#[tokio::test]
async fn isolated_actor_grants_and_frozen_snapshot_expire_without_agent_calls() {
    let (b, n) = fixture().await;
    let owner = device("viewer");
    b.run_automation(
        owner.clone(),
        json!({"op":"start","kind":"browser","threadId":"alpha","allowSessionClicks":true}),
    )
    .await
    .unwrap();
    assert!(b
        .run_agent_tool("alpha", "browser_read", json!({"op":"inspect"}))
        .await
        .is_err());
    assert!(b
        .run_automation(
            owner.clone(),
            json!({"op":"set_agent_control","enabled":true})
        )
        .await
        .is_err());
    b.run_automation(
        owner.clone(),
        json!({"op":"set_agent_control","enabled":true,"threadId":"alpha","readOnly":true}),
    )
    .await
    .unwrap();
    let preview = b
        .run_automation(
            owner.clone(),
            json!({"op":"capture_reference","threadId":"alpha"}),
        )
        .await
        .unwrap();
    let id = preview["sourceId"].as_str().unwrap();
    assert!(b.resolve_reference("beta", id).is_none());
    assert!(b.resolve_reference("alpha", "untrusted").is_none());
    b.state.lock().await.current_text_excerpt = "unselected text".into();
    assert_eq!(
        b.resolve_reference("alpha", id).unwrap().text_excerpt,
        "page excerpt"
    );
    assert!(b
        .run_agent_tool("alpha", "browser_use", json!({"op":"click"}))
        .await
        .is_err());
    let res = b
        .run_agent_tool("alpha", "browser_read", json!({"op":"inspect"}))
        .await
        .unwrap();
    assert!(res.contains("page excerpt") && !res.contains("preview"));
    assert!(b
        .run_agent_tool("beta", "browser_read", json!({"op":"inspect"}))
        .await
        .is_err());
    b.state.lock().await.expires = Some(Instant::now());
    assert!(b
        .run_agent_tool("alpha", "browser_read", json!({"op":"inspect"}))
        .await
        .is_err());
    assert!(b.resolve_reference("alpha", id).is_none());
    assert_eq!(n.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn detached_view_and_reconnected_owner_keep_the_page_but_not_control() {
    let (b, n) = fixture().await;
    let first = device("first");
    let start = b
        .run_automation(
            first.clone(),
            json!({"op":"start","kind":"browser","viewId":"v1","threadId":"alpha"}),
        )
        .await
        .unwrap();
    let sid = &start["sessionId"];
    b.run_automation(first.clone(),json!({"op":"set_agent_control","enabled":true,"sessionId":sid,"viewId":"v1","threadId":"alpha"})).await.unwrap();
    first.close();
    assert!(b.frame_target().await.is_none());
    assert!(b
        .run_agent_tool("alpha", "browser_read", json!({"op":"inspect"}))
        .await
        .is_err());
    let second = device("second");
    assert!(b.busy().await);
    assert_eq!(
        b.run_automation(second.clone(), json!({"op":"status"}))
            .await
            .unwrap()["sessionId"],
        *sid
    );
    assert!(b
        .run_automation(second.clone(), json!({"op":"inspect"}))
        .await
        .is_err());
    b.run_automation(
        second.clone(),
        json!({"op":"attach_view","viewId":"v2","worktreeId":"wt","sessionId":sid}),
    )
    .await
    .unwrap();
    assert!(b
        .run_automation(
            second.clone(),
            json!({"op":"stop","viewId":"v1","sessionId":sid})
        )
        .await
        .is_err());
    assert!(b
        .run_automation(
            second.clone(),
            json!({"op":"stop","viewId":"v2","sessionId":"stale"})
        )
        .await
        .is_err());
    assert_eq!(n.load(Ordering::SeqCst), 1);
    b.run_automation(second, json!({"op":"stop","viewId":"v2","sessionId":sid}))
        .await
        .unwrap();
    assert!(!b.busy().await);
}

#[tokio::test]
async fn forwarded_devices_cannot_open_host_desktop_or_claim_another_devices_page() {
    let (b, n) = fixture().await;
    let peer = |name: &str| {
        ClientConn::new(
            name.into(),
            true,
            ClientRole::Paired {
                device_id: name.into(),
                role: Arc::new(|| "control".into()),
            },
        )
        .0
    };
    let a = peer("a");
    assert!(!a.local);
    for action in [
        json!({"op":"start","kind":"computer","desktopMode":"background","command":"unused"}),
        json!({"op":"start","kind":"browser","profile":"persistent"}),
        json!({"op":"start","kind":"browser","allowedOrigins":["http://localhost"]}),
        json!({"op":"login"}),
        json!({"op":"windows"}),
    ] {
        assert!(b.run_automation(a.clone(), action).await.is_err());
    }
    let start = b
        .run_automation(a.clone(), json!({"op":"start","kind":"browser"}))
        .await
        .unwrap();
    a.close();
    assert!(b
        .run_automation(
            peer("b"),
            json!({"op":"attach_view","sessionId":start["sessionId"]})
        )
        .await
        .is_err());
    assert_eq!(n.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn approved_start_never_replaces_another_session_created_during_review() {
    let (b, n) = fixture().await;
    let owner = device("ui");
    let bridge = Arc::downgrade(&b);
    b.set_approval_hook(Arc::new(move |_, _, _, _, _| {
        let br = bridge.upgrade().unwrap();
        let viewer = owner.clone();
        Box::pin(async move {
            br.run_automation(
                viewer,
                json!({"op":"start","kind":"browser","threadId":"beta"}),
            )
            .await
            .unwrap();
            (true, String::new())
        })
    }));
    assert!(b
        .run_agent_tool(
            "alpha",
            "browser_use",
            json!({"op":"navigate","url":"http://localhost/"})
        )
        .await
        .is_err());
    assert_eq!(n.load(Ordering::SeqCst), 1);
}
