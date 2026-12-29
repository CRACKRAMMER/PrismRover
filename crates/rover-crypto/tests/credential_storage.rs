#![cfg(target_os = "linux")]
use rover_crypto::{DeviceVault, VaultSecurityBackend};

#[test]
fn session_storage_does_not_persist_without_consent() {
    if std::env::var_os("ROVER_TEST_VAULT_CHILD").is_none() {
        let dir = tempfile::tempdir().unwrap();
        for locked in [false, true] {
            if locked {
                use std::os::unix::fs::PermissionsExt;
                let tool = dir.path().join("secret-tool");
                std::fs::write(&tool, "#!/bin/sh\n: > \"$HOME/unexpected-helper\"\nexit 1\n").unwrap();
                std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o700)).unwrap();
            }
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .env_clear()
                .env("HOME", dir.path())
                .env("PATH", dir.path())
                .env("DISPLAY", ":0")
                .env("DBUS_SESSION_BUS_ADDRESS", "unix:path=/nonexistent")
                .env("ROVER_TEST_VAULT_CHILD", "1")
                .status()
                .unwrap();
            assert!(status.success());
            assert!(!dir.path().join("unexpected-helper").exists(), "credential helper must not be chosen from a private PATH");
        }
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let open = || DeviceVault::open_client(home.path().to_path_buf(), "smoke", "Smoke").unwrap();
    let vault = open();
    vault.secret_set("fake", "temporary").unwrap();
    assert_eq!(vault.security_backend(), VaultSecurityBackend::SessionOnly);
    assert_eq!(
        vault.secret_get("fake").unwrap().as_deref(),
        Some("temporary")
    );
    assert_eq!(open().secret_get("fake").unwrap(), None);
    assert!(!vault.secrets_enc_path().exists());
    vault.allow_file_storage().unwrap();
    let reopened = open();
    assert_eq!(
        reopened.secret_get("fake").unwrap().as_deref(),
        Some("temporary")
    );
    assert_eq!(
        reopened.security_backend(),
        VaultSecurityBackend::FileFallback
    );
    reopened.secret_delete("fake").unwrap();
    assert_eq!(open().secret_get("fake").unwrap(), None);
}
