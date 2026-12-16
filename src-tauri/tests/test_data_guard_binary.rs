//! Integration test verifying that the `lantern` debug binary refuses to touch
//! real user data directories when `LANTERN_TEST=1` is set, while allowing an
//! isolated temporary `HOME` / data root.

#![cfg(all(debug_assertions, not(any(target_os = "ios", target_os = "android"))))]

use std::path::PathBuf;
use std::process::{Command, Stdio};

use tempfile::TempDir;

fn lantern_binary() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_lantern"))
}

#[test]
fn lantern_mcp_panics_when_lantern_test_hits_real_user_data_dir() {
    let binary = lantern_binary();
    assert!(
        binary.exists(),
        "lantern binary not built at {}",
        binary.display()
    );

    let out = Command::new(&binary)
        .arg("mcp")
        .env("LANTERN_TEST", "1")
        .env_remove("LANTERN_E2E_ALLOW_RUNNER_DEV_DIR")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("spawn lantern mcp");

    assert!(
        !out.status.success(),
        "lantern mcp should fail under LANTERN_TEST=1 without an isolated HOME"
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("Refusing to access real Lantern user data path"),
        "expected real-user-data guard panic on stderr, got: {stderr}"
    );
}

#[test]
fn lantern_mcp_allows_isolated_temp_home_under_lantern_test() {
    let home = TempDir::new().unwrap();
    let binary = lantern_binary();

    let out = Command::new(&binary)
        .arg("mcp")
        .env("LANTERN_TEST", "1")
        .env_remove("LANTERN_E2E_ALLOW_RUNNER_DEV_DIR")
        .env("HOME", home.path())
        .env("XDG_DATA_HOME", home.path().join(".local/share"))
        .env("APPDATA", home.path().join("AppData/Roaming"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("spawn lantern mcp");

    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        !stderr.contains("Refusing to access real Lantern user data path"),
        "isolated temp HOME should pass the guard, got stderr: {stderr}"
    );
    assert!(
        stderr.contains("no library found"),
        "expected normal missing-library error on isolated temp HOME, got: {stderr}"
    );
}
