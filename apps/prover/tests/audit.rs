#[test]
fn agy_audit_is_offline_fail_closed_and_contains_no_host_details() {
    let dir = std::env::temp_dir().join(format!("prism-guard-test-{}", std::process::id()));
    std::fs::create_dir(&dir).expect("new test dir");
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_prover"))
        .env_clear()
        .env("HOME", &dir)
        .env("USERPROFILE", &dir)
        .env("PATH", &dir)
        .env("OPENAI_API_KEY", "fixture_value_never_print")
        .current_dir(&dir)
        .args(["audit-agy", "--json"])
        .output()
        .expect("prover audit-agy");
    std::fs::remove_dir(&dir).expect("must not create files");
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stderr.is_empty());
    let report = String::from_utf8(output.stdout).expect("JSON output");
    assert!(!report.contains("fixture_value_never_print"));
    assert!(!report.contains("prism-guard-test"));
    let audit: serde_json::Value = serde_json::from_str(&report).expect("valid audit");
    assert_eq!(audit["status"], "BLOCK");
    assert_eq!(audit["executable"], false);
    assert_eq!(audit["runtimeEvidence"], "missing");
    assert!(audit["observed"]["http429"].is_null());
}
