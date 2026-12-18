use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

use tokio::process::Command;

async fn launch(dir: &std::path::Path, flag: &str, port: u16) -> std::process::Output {
    let config = dir.join("config.toml");
    std::fs::write(&config, "").unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_wedit"));
    command
        .env("WEDIT_CONFIG", config)
        .env("RUST_LOG", "warn")
        .args([flag, "--json", "--no-open", "--host", "127.0.0.1", "-p"])
        .arg(port.to_string())
        .arg(dir.join("notes.md"));

    // output() waits for EOF on both pipes, even after the launcher exits.
    tokio::time::timeout(Duration::from_secs(5), command.output())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn detach_releases_pipes_and_reports_a_live_server() {
    let dir = tempfile::tempdir().unwrap();
    let output = launch(dir.path(), "-d", 0).await;
    assert!(output.status.success(), "{output:?}");
    let ready: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(ready["event"], "ready");
    let (addr, key) = ready["local_url"]
        .as_str()
        .unwrap()
        .strip_prefix("http://")
        .unwrap()
        .split_once("/#")
        .unwrap();
    let mut socket = TcpStream::connect(addr).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    write!(socket, "POST /api/exit HTTP/1.1\r\nHost: {addr}\r\nx-wedit-key: {key}\r\nConnection: close\r\n\r\n").unwrap();
    let mut response = String::new();
    socket.read_to_string(&mut response).unwrap();
    assert!(response.starts_with("HTTP/1.1 204"), "{response}");
}

#[tokio::test]
async fn detach_reports_bind_failure() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let output = launch(
        dir.path(),
        "--detach",
        listener.local_addr().unwrap().port(),
    )
    .await;
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(!output.stderr.is_empty());
}

#[tokio::test]
async fn unopened_session_reports_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "").unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_wedit"));
    command
        .env("WEDIT_CONFIG", config)
        .args([
            "--timeout",
            "1",
            "--no-open",
            "--json",
            "--host",
            "127.0.0.1",
            "-p",
            "0",
        ])
        .arg(dir.path().join("notes.md"))
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(5), command.output())
        .await
        .unwrap()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let events: Vec<_> = serde_json::Deserializer::from_slice(&output.stdout)
        .into_iter::<serde_json::Value>()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(events[0]["event"], "ready");
    assert_eq!(events[1]["event"], "done");
    assert_eq!(events[1]["reason"], "timeout");
}
