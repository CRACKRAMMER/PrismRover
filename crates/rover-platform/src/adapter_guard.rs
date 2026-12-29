//! The Rust host does not implement the historical Antigravity harness.
//! Never route that adapter through an ungoverned provider, helper or MCP
//! transport. This protects known launch paths, not arbitrary owner programs.
use std::path::Path;

pub const BLOCKED: &str =
    "Antigravity adapter unavailable: missing runtime evidence (prover audit-agy)";

fn leaf(value: &str) -> &str {
    value
        .trim()
        .trim_matches(['\'', '"'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
}

fn protected_name(value: &str) -> bool {
    let name = leaf(value)
        .trim_end_matches([' ', '.'])
        .to_ascii_lowercase();
    let name = [
        ".exe", ".cmd", ".bat", ".com", ".ps1", ".sh", ".mjs", ".js", ".py",
    ]
    .iter()
    .find_map(|s| name.strip_suffix(s))
    .unwrap_or(&name);
    matches!(
        name,
        "agy"
            | "agy-cli"
            | "agy_cli"
            | "antigravity"
            | "antigravity-cli"
            | "antigravity_cli"
            | "antigravitycli"
    )
}

pub fn retired_driver(driver: &str) -> bool {
    protected_name(driver)
        || matches!(
            driver.trim().to_ascii_lowercase().as_str(),
            "gemini" | "gemini-cli" | "gemini_cli" | "geminicli"
        )
}

pub fn protected_binary(value: &str) -> bool {
    let value = value.trim().trim_matches(['\'', '"']);
    protected_name(value)
        || (Path::new(value).is_absolute()
            && std::fs::canonicalize(value)
                .ok()
                .is_some_and(|path| protected_name(&path.to_string_lossy())))
}

pub fn check_command(command: &str, args: &[String]) -> Result<(), &'static str> {
    if protected_binary(command) {
        return Err(BLOCKED);
    }
    // Interpreters, env, script and package runners can move the target to argv.
    // Inspect tokens locally. Never log argv or resolve arbitrary option values.
    if args.iter().any(|arg| {
        protected_name(arg)
            || arg
                .split([' ', '\t', '\n', '\r', ';', '|', '&', '=', '(', ')'])
                .any(protected_name)
            || (matches!(
                leaf(command).to_ascii_lowercase().trim_end_matches(".exe"),
                "env"
                    | "node"
                    | "npm"
                    | "npx"
                    | "bun"
                    | "deno"
                    | "python"
                    | "python3"
                    | "uv"
                    | "uvx"
                    | "sh"
                    | "bash"
                    | "zsh"
                    | "powershell"
                    | "pwsh"
                    | "cmd"
            ) && protected_binary(arg))
    }) {
        return Err(BLOCKED);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gate_recognizes_driver_paths_wrappers_and_windows_extensions() {
        for value in [
            "agy",
            "/test/AGY",
            r"C:\Users\Test\AgY.CMD",
            "Antigravity.exe",
            "@google/antigravity-cli",
        ] {
            assert!(check_command(value, &[]).is_err());
            assert!(check_command("env", &[value.into(), "acp".into()]).is_err());
        }
        assert!(check_command("bash", &["-lc".into(), "exec 'agy' acp".into()]).is_err());
        assert!(check_command("acp", &["--model".into(), "agy-foo".into()]).is_ok());
        assert!(check_command("/test/antigravity/tools/other", &[]).is_ok());
        assert!(retired_driver("Gemini_CLI"));
        assert!(!retired_driver("api"));
    }

    #[cfg(unix)]
    #[test]
    fn launch_checks_symlink_target_again_after_registration() {
        let tmp = tempfile::tempdir().unwrap();
        let executable = tmp.path().join("agy");
        let alias = tmp.path().join("worker");
        assert!(check_command(alias.to_str().unwrap(), &[]).is_ok());
        std::fs::write(&executable, "never run").unwrap();
        std::os::unix::fs::symlink(&executable, &alias).unwrap();
        assert!(check_command(alias.to_str().unwrap(), &[]).is_err());
        assert!(check_command("node", &[alias.to_string_lossy().into_owned()]).is_err());
    }
}
