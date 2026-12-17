use std::path::Path;
use std::process::Stdio;

use serde::Deserialize;
use tokio::process::Command;
use tracing::{debug, info, warn};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RexMode {
    Auto,
    ForceOn,
    ForceOff,
}

pub fn resolve_rex_mode(mode: RexMode) -> bool {
    match mode {
        RexMode::ForceOff => false,
        RexMode::ForceOn => true,
        RexMode::Auto => is_rex_env() && is_executable_in_path("rex"),
    }
}

fn is_rex_env() -> bool {
    let has_rex_block = std::env::var_os("REX_BLOCK").is_some_and(|v| !v.is_empty());
    let is_rex_browser = std::env::var_os("BROWSER").is_some_and(|v| v == "rex-open");
    has_rex_block || is_rex_browser
}

fn is_executable_in_path(bin: &str) -> bool {
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&paths).any(|dir| {
        let candidate = dir.join(bin);
        is_executable_file(&candidate)
    })
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Opens `url` in the browser (via `rex open` or the OS default opener).
/// Returns `Some(port)` if opened via Rex so the caller can clean up forwards on exit.
pub fn open_browser(url: &str, port: u16, use_rex: bool) -> Option<u16> {
    info!(url, port, use_rex, "opening browser");

    let (program, args): (&str, Vec<String>) = if use_rex {
        ("rex", vec!["open".to_string(), url.to_string()])
    } else {
        #[cfg(target_os = "macos")]
        {
            ("open", vec![url.to_string()])
        }
        #[cfg(target_os = "windows")]
        {
            (
                "cmd",
                vec![
                    "/C".to_string(),
                    "start".to_string(),
                    String::new(),
                    url.to_string(),
                ],
            )
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            ("xdg-open", vec![url.to_string()])
        }
    };

    let child = match Command::new(program)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(err) => {
            eprintln!("Could not open the browser. Open {url} manually.");
            debug!(program, error = %err, "failed to launch browser opener");
            return None;
        }
    };

    let url = url.to_owned();
    let program_name = program.to_string();
    tokio::spawn(async move {
        match child.wait_with_output().await {
            Ok(out) if !out.status.success() => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                eprintln!("Could not open the browser. Open {url} manually.");
                debug!(
                    program = %program_name,
                    exit_code = ?out.status.code(),
                    stderr = %stderr.trim(),
                    "browser opener exited with non-zero status"
                );
            }
            Err(err) => {
                eprintln!("Open {url} manually if the browser did not open.");
                debug!(program = %program_name, error = %err, "failed waiting on browser opener");
            }
            _ => {}
        }
    });

    if use_rex {
        Some(port)
    } else {
        None
    }
}

#[derive(Deserialize)]
struct RexForwardList {
    #[serde(default)]
    forwards: Vec<RexForward>,
}

#[derive(Deserialize)]
struct RexForward {
    #[serde(default)]
    direction: String,
    #[serde(default)]
    connect: String,
    #[serde(default)]
    block_id: String,
}

pub fn find_matching_rex_block_ids(json_str: &str, port: u16) -> Vec<String> {
    let Ok(list) = serde_json::from_str::<RexForwardList>(json_str) else {
        return Vec::new();
    };
    let localhost_target = format!("localhost:{port}");
    let loopback_target = format!("127.0.0.1:{port}");

    list.forwards
        .into_iter()
        .filter(|fwd| {
            fwd.direction == "local"
                && !fwd.block_id.is_empty()
                && (fwd.connect == localhost_target || fwd.connect == loopback_target)
        })
        .map(|fwd| fwd.block_id)
        .collect()
}

pub async fn find_rex_forwards(port: u16) -> Vec<String> {
    // Discard stderr because `rex fwd ls --json` prints "No forwards." to stderr when empty.
    let output = match Command::new("rex")
        .args(["fwd", "ls", "--json"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .await
    {
        Ok(out) => out,
        Err(err) => {
            warn!(port, error = %err, "failed to run `rex fwd ls --json`");
            return Vec::new();
        }
    };

    if !output.status.success() || output.stdout.is_empty() {
        return Vec::new();
    }

    let raw = String::from_utf8_lossy(&output.stdout);
    find_matching_rex_block_ids(&raw, port)
}

pub async fn close_rex_forwards(port: u16, ids: Vec<String>) {
    if ids.is_empty() {
        return;
    }

    match Command::new("rex")
        .args(["fwd", "close"])
        .args(&ids)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .await
    {
        Ok(res) if res.status.success() => {
            info!(port, block_ids = ?ids, "closed rex port forwards");
        }
        Ok(res) => {
            let stderr = String::from_utf8_lossy(&res.stderr);
            warn!(
                port,
                block_ids = ?ids,
                exit_code = ?res.status.code(),
                stderr = %stderr.trim(),
                "failed to close rex port forwards"
            );
        }
        Err(err) => {
            warn!(port, block_ids = ?ids, error = %err, "failed to execute `rex fwd close`");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_local_rex_forwards_for_port() {
        let json = r#"{
            "forwards": [
                {"block_id": "blk-1", "direction": "local", "connect": "127.0.0.1:8080"},
                {"block_id": "blk-2", "direction": "local", "connect": "localhost:8080"},
                {"block_id": "blk-3", "direction": "remote", "connect": "localhost:8080"},
                {"block_id": "blk-4", "direction": "local", "connect": "localhost:9000"},
                {"block_id": "", "direction": "local", "connect": "localhost:8080"}
            ]
        }"#;
        assert_eq!(
            find_matching_rex_block_ids(json, 8080),
            vec!["blk-1", "blk-2"]
        );
        assert!(find_matching_rex_block_ids("not json", 8080).is_empty());
    }
}
