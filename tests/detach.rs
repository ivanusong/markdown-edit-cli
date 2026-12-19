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

#[cfg(unix)]
#[tokio::test]
async fn detach_reaps_server_if_ready_output_fails() {
    use std::os::fd::OwnedFd;
    use std::os::unix::net::UnixStream;

    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "").unwrap();
    let addr = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    let (reader, writer) = UnixStream::pair().unwrap();
    drop(reader);
    let mut command = Command::new(env!("CARGO_BIN_EXE_wedit"));
    command
        .env("WEDIT_CONFIG", config)
        .args([
            "-d",
            "--json",
            "--no-open",
            "--timeout",
            "10",
            "--host",
            "127.0.0.1",
            "-p",
        ])
        .arg(addr.port().to_string())
        .arg(dir.path().join("notes.md"))
        .stdout(OwnedFd::from(writer))
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        command.spawn().unwrap().wait_with_output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(!output.stderr.is_empty());
    TcpListener::bind(addr).expect("detached server still owns the port after failed output");
}

#[tokio::test]
async fn relay_config_requires_opt_in_and_failed_share_never_reports_ready() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(
        &config,
        "[[relays]]\nurl = \"invalid\"\ntoken = \"private-token\"",
    )
    .unwrap();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_wedit"));
    cmd.env("WEDIT_CONFIG", config)
        .args(["--no-open", "--json", "--timeout", "1", "--port", "0"])
        .arg(dir.path().join("notes.md"));
    let output = tokio::time::timeout(Duration::from_secs(5), cmd.output())
        .await
        .unwrap()
        .unwrap();
    assert!(output.status.success());
    let mut events =
        serde_json::Deserializer::from_slice(&output.stdout).into_iter::<serde_json::Value>();
    let ready = events.next().unwrap().unwrap();
    assert_eq!(ready["event"], "ready");
    assert!(ready.get("relay_url").is_none());

    let output = tokio::time::timeout(Duration::from_secs(5), cmd.args(["-d", "--share"]).output())
        .await
        .unwrap()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(!String::from_utf8_lossy(&output.stderr).contains("private-token"));
    let event: serde_json::Value = serde_json::from_slice(&output.stderr).unwrap();
    assert_eq!(event["event"], "relay_error");
    assert_eq!(event["official_relay"], "https://relay.wedit.app");
    assert!(event["error"]
        .as_str()
        .unwrap()
        .contains("--relay https://relay.wedit.app"));
}

fn shutdown_detached(ready: &serde_json::Value) {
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
    write!(
        socket,
        "POST /api/exit HTTP/1.1\r\nHost: {addr}\r\nx-wedit-key: {key}\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut response = String::new();
    socket.read_to_string(&mut response).unwrap();
    assert!(response.starts_with("HTTP/1.1 204"), "{response}");
}

#[tokio::test]
async fn config_flag_creates_template_preserves_existing_and_recovers_broken_file() {
    let dir = tempfile::tempdir().unwrap();
    let cfg_path = dir.path().join("nested").join("config.toml");

    // 1. Missing config: creates parent dir + commented template and opens it.
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        Command::new(env!("CARGO_BIN_EXE_wedit"))
            .env("WEDIT_CONFIG", &cfg_path)
            .args(["--config", "-d", "--json", "--no-open", "--host", "127.0.0.1", "-p", "0"])
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(output.status.success(), "{output:?}");
    let ready: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(ready["event"], "ready");
    assert_eq!(
        ready["file"].as_str().unwrap(),
        std::fs::canonicalize(&cfg_path).unwrap().to_string_lossy()
    );
    shutdown_detached(&ready);

    let created = std::fs::read_to_string(&cfg_path).unwrap();
    assert!(created.contains("# wedit configuration file"));
    assert!(created.lines().all(|l| l.is_empty() || l.starts_with('#')));

    // 2. Existing config: opens without overwriting user content.
    std::fs::write(&cfg_path, "open = false\n").unwrap();
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        Command::new(env!("CARGO_BIN_EXE_wedit"))
            .env("WEDIT_CONFIG", &cfg_path)
            .args(["--config", "-d", "--json", "--no-open", "--host", "127.0.0.1", "-p", "0"])
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(output.status.success(), "{output:?}");
    let ready: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    shutdown_detached(&ready);
    assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), "open = false\n");

    // 3. Broken config: falls back to defaults so the user can still open and fix it.
    std::fs::write(&cfg_path, "port = [broken\n").unwrap();
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        Command::new(env!("CARGO_BIN_EXE_wedit"))
            .env("WEDIT_CONFIG", &cfg_path)
            .args(["--config", "-d", "--json", "--no-open", "--host", "127.0.0.1", "-p", "0"])
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(output.status.success(), "{output:?}");
    let ready: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    shutdown_detached(&ready);
    assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), "port = [broken\n");
}

#[test]
fn directory_requires_a_terminal_before_startup() {
    let dir = tempfile::tempdir().unwrap();
    for args in [vec![], vec!["-d"], vec!["."], vec![".", "-d"]] {
        let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_wedit"));
        let output = command
            .current_dir(dir.path())
            .args(args)
            .args(["--json", "--no-open", "--timeout", "1"])
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8_lossy(&output.stderr).contains("interactive terminal"));
    }
}
