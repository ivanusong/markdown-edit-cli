use std::process::Stdio;
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full};
use hyper::header::{HeaderMap, CONTENT_TYPE, LOCATION};
use hyper::{Request, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{client_async, WebSocketStream};

async fn http_pending(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Vec<u8>,
) -> hyper::Response<hyper::body::Incoming> {
    let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    tokio::spawn(conn);
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header(hyper::header::HOST, format!("127.0.0.1:{port}"))
        .header(hyper::header::CONNECTION, "close");
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    sender
        .send_request(req.body(Full::new(Bytes::from(body))).unwrap())
        .await
        .unwrap()
}

async fn http(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Vec<u8>,
) -> (StatusCode, HeaderMap, Bytes) {
    let resp = http_pending(port, method, path, headers, body).await;
    let (parts, body) = resp.into_parts();
    (
        parts.status,
        parts.headers,
        body.collect().await.unwrap().to_bytes(),
    )
}

async fn websocket(
    port: u16,
    path: &str,
    header: Option<(&'static str, &str)>,
) -> Result<WebSocketStream<TcpStream>, StatusCode> {
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Error};
    let mut req = format!("ws://127.0.0.1:{port}{path}")
        .into_client_request()
        .unwrap();
    if let Some((k, v)) = header {
        req.headers_mut().insert(k, v.parse().unwrap());
    }
    let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    match client_async(req, stream).await {
        Ok((ws, resp)) => {
            assert_eq!(resp.headers()["sec-websocket-protocol"], "wedit");
            Ok(ws)
        }
        Err(Error::Http(resp)) => Err(resp.status()),
        Err(err) => panic!("{err}"),
    }
}

async fn next_json(ws: &mut WebSocketStream<TcpStream>) -> serde_json::Value {
    loop {
        if let WsMessage::Text(text) = ws.next().await.unwrap().unwrap() {
            return serde_json::from_str(&text).unwrap();
        }
    }
}

async fn spawn_wedit(dir: &std::path::Path, relay_port: u16) -> (Child, String) {
    let config = dir.join("config.toml");
    std::fs::write(&config, "").unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_wedit"))
        .current_dir(dir)
        .env("WEDIT_CONFIG", &config)
        .env("RUST_LOG", "warn")
        .args([
            "notes.md",
            "--relay",
            &format!("http://127.0.0.1:{relay_port}"),
            "--relay-token",
            "test",
            "--timeout",
            "2",
            "--no-open",
            "--json",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).await.unwrap();
    let ready: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(ready["event"], "ready", "{ready}");
    let url = ready["url"].as_str().expect("ready.url missing").to_owned();
    assert_eq!(ready["relay_url"], url);
    assert!(ready.get("network_url").is_none());
    tokio::spawn(async move {
        let _ = tokio::io::copy(&mut stdout, &mut tokio::io::sink()).await;
    });
    (child, url)
}

async fn put_file(
    port: u16,
    path: &str,
    key: &str,
    payload: serde_json::Value,
) -> serde_json::Value {
    let body = payload.to_string();
    let (status, _, resp) = http(
        port,
        "PUT",
        path,
        &[("x-wedit-key", key), ("content-type", "application/json")],
        body.into_bytes(),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "PUT failed: {}",
        String::from_utf8_lossy(&resp)
    );
    serde_json::from_slice(&resp).unwrap()
}

async fn wait_gone(port: u16, path: &str) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let (status, _, _) = http(port, "GET", path, &[], vec![]).await;
        if status == StatusCode::NOT_FOUND {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "relay kept the session after exit: {status}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn closed(ws: &mut WebSocketStream<TcpStream>) -> Option<CloseCode> {
    while let Some(Ok(msg)) = ws.next().await {
        if let WsMessage::Close(frame) = msg {
            return frame.map(|f| f.code);
        }
    }
    None
}

#[tokio::test]
async fn relay_end_to_end() {
    // Cargo only builds this package's binaries for integration tests.
    let mut build = std::process::Command::new(env!("CARGO"));
    build.args(["build", "-p", "wedit-relay"]);
    if !cfg!(debug_assertions) {
        build.arg("--release");
    }
    assert!(build.status().unwrap().success());
    tokio::time::timeout(Duration::from_secs(30), exercise_relay())
        .await
        .unwrap();
}

async fn exercise_relay() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("notes.md"), "# Hello\n").unwrap();
    let bin = std::path::Path::new(env!("CARGO_BIN_EXE_wedit"))
        .with_file_name(format!("wedit-relay{}", std::env::consts::EXE_SUFFIX));
    let mut relay = Command::new(bin)
        .args(["--listen", "127.0.0.1:0", "--token", "test"])
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut logs = BufReader::new(relay.stderr.take().unwrap()).lines();
    let event: serde_json::Value =
        serde_json::from_str(&logs.next_line().await.unwrap().unwrap()).unwrap();
    let addr = event["addr"]
        .as_str()
        .unwrap()
        .parse::<std::net::SocketAddr>()
        .unwrap();
    let relay_port = addr.port();

    // A stalled request must not keep an unopened share alive past its timeout.
    let (mut unopened, url) = spawn_wedit(dir.path(), relay_port).await;
    let (base, key) = url.split_once('#').unwrap();
    let path = base.parse::<hyper::Uri>().unwrap().path().to_owned();
    let mut upload = TcpStream::connect(addr).await.unwrap();
    let request = format!(
        "POST {path}api/upload?filename=x.bin HTTP/1.1\r\nHost: {addr}\r\n\
         X-Wedit-Key: {key}\r\nContent-Length: 9999\r\n\r\nx"
    );
    upload.write_all(request.as_bytes()).await.unwrap();
    let status = tokio::time::timeout(Duration::from_secs(5), unopened.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(status.success());
    wait_gone(relay_port, &path).await;
    drop(upload);

    // Relay token auth: missing and wrong bearer tokens cannot open a tunnel.
    for auth in [None, Some(("authorization", "Bearer wrong"))] {
        let status = websocket(relay_port, "/_tunnel", auth).await.unwrap_err();
        assert!(matches!(status.as_u16(), 401 | 403));
    }

    // Only proxy the outbound tunnel so dropping it simulates a network cut.
    let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_port = proxy.local_addr().unwrap().port();
    let (cut, mut drop_first) = tokio::sync::oneshot::channel();
    let (resumed, reconnected) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let bridge = |mut client: TcpStream| async move {
            let mut upstream = TcpStream::connect(("127.0.0.1", relay_port)).await.unwrap();
            let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
        };
        let (first, _) = proxy.accept().await.unwrap();
        tokio::select! { _=bridge(first)=>panic!("unexpected tunnel close"), _=&mut drop_first=>{} }
        let (second, _) = proxy.accept().await.unwrap();
        resumed.send(()).unwrap();
        bridge(second).await;
    });
    let (mut wedit, share_url) = spawn_wedit(dir.path(), proxy_port).await;
    let (page_path, key) = share_url
        .strip_prefix(&format!("http://127.0.0.1:{proxy_port}"))
        .unwrap()
        .split_once('#')
        .unwrap();
    let id_path = page_path.strip_suffix('/').unwrap();

    // `/<id>` redirects to `/<id>/`.
    let (status, headers, _) = http(relay_port, "GET", id_path, &[], vec![]).await;
    assert_eq!(status, StatusCode::FOUND);
    assert!(headers[LOCATION].to_str().unwrap().ends_with(page_path));

    // Page loads through the tunnel.
    let (status, headers, body) = http(relay_port, "GET", page_path, &[], vec![]).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers[CONTENT_TYPE]
        .to_str()
        .unwrap()
        .contains("text/html"));
    assert!(String::from_utf8_lossy(&body).contains("<body"));

    // WebSocket requires the key through the subprotocol and is already connected
    // when the tunnel drops, as with a real browser tab.
    let ws_path = format!("{id_path}/ws");
    let header = "sec-websocket-protocol";
    assert_eq!(
        websocket(relay_port, &ws_path, Some((header, "wedit")))
            .await
            .unwrap_err(),
        StatusCode::FORBIDDEN
    );
    let protocol = format!("wedit, key.{key}");
    let connect = || async {
        let mut ws = websocket(relay_port, &ws_path, Some((header, &protocol)))
            .await
            .unwrap();
        assert_eq!(next_json(&mut ws).await["type"], "file_changed");
        ws
    };
    let mut ws = connect().await;
    cut.send(()).unwrap();
    closed(&mut ws).await;
    reconnected.await.unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while http(relay_port, "GET", page_path, &[], vec![]).await.0 != StatusCode::OK {
        assert!(Instant::now() < deadline, "original share did not resume");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // A new WebSocket can reconnect through the same share link.
    let mut ws = connect().await;

    // Editor API requires the access key from the URL fragment.
    let file_path = format!("{page_path}api/file");
    for headers in [vec![], vec![("x-wedit-key", "wrong-key")]] {
        let (status, _, _) = http(relay_port, "GET", &file_path, &headers, vec![]).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    let key_headers = [("x-wedit-key", key)];
    let (status, _, body) = http(relay_port, "GET", &file_path, &key_headers, vec![]).await;
    assert_eq!(status, StatusCode::OK);
    let file: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(file["content"], "# Hello\n");
    let version = file["version"].as_str().unwrap().to_owned();
    let asset_key = file["asset_key"].as_str().unwrap().to_owned();

    // Write file through the relay and verify both disk and subsequent reads.
    let saved = put_file(
        relay_port,
        &file_path,
        key,
        serde_json::json!({"base_version":version,"content":"# Updated\n"}),
    )
    .await;
    let v2 = saved["version"].as_str().unwrap().to_owned();
    assert_ne!(v2, version);
    assert_eq!(
        std::fs::read_to_string(dir.path().join("notes.md")).unwrap(),
        "# Updated\n"
    );
    let (status, _, body) = http(relay_port, "GET", &file_path, &key_headers, vec![]).await;
    assert_eq!(status, StatusCode::OK);
    let file: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(file["content"], "# Updated\n");
    assert_eq!(file["version"], v2);
    let event = next_json(&mut ws).await;
    assert_eq!(event["type"], "file_changed", "{event}");
    assert_eq!(event["version"], v2);

    // Both directions must span many windows.
    let mut payload = vec![0; 20 << 20];
    getrandom::fill(&mut payload).unwrap();
    let upload_path = format!("{page_path}api/upload?filename=big.bin");
    let (status, _, body) = http(
        relay_port,
        "POST",
        &upload_path,
        &[
            ("x-wedit-key", key),
            ("content-type", "application/octet-stream"),
        ],
        payload.clone(),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "upload failed: {}",
        String::from_utf8_lossy(&body)
    );
    let upload: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(upload["bytes"].as_u64(), Some(payload.len() as u64));
    let asset_url = format!(
        "{page_path}api/assets/{}?s={asset_key}",
        upload["url"].as_str().unwrap()
    );
    // A paused consumer must not block other streams or lose data.
    let paused = http_pending(relay_port, "GET", &asset_url, &[], vec![]).await;
    assert_eq!(paused.status(), StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let (status, _, body) = tokio::time::timeout(
        Duration::from_secs(2),
        http(relay_port, "GET", &file_path, &key_headers, vec![]),
    )
    .await
    .expect("GET /api/file blocked by paused attachment");
    assert_eq!(status, StatusCode::OK);
    let file: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(file["content"], "# Updated\n");
    let body = tokio::time::timeout(Duration::from_secs(5), paused.into_body().collect())
        .await
        .expect("paused attachment download did not resume")
        .expect("paused attachment download failed")
        .to_bytes();
    assert_eq!(body.len(), payload.len());
    assert!(body == payload, "resumed download differs from upload");

    // Closing one tab with pagehide-saved gets a normal close reply and leaves
    // the other connection active.
    let mut closing = connect().await;
    closing
        .send(WsMessage::Close(Some(CloseFrame {
            code: CloseCode::Normal,
            reason: "pagehide-saved".into(),
        })))
        .await
        .unwrap();
    assert_eq!(closed(&mut closing).await, Some(CloseCode::Normal));

    // WebSocket pushes file_changed while the other connection stays open.
    use sha2::{Digest, Sha256};
    let saved = put_file(
        relay_port,
        &file_path,
        key,
        serde_json::json!({
            "base_version": v2,
            "patch": {"start":2,"delete":7,"insert":"实时"},
            "target_hash":format!("{:x}",Sha256::digest("# 实时\n".as_bytes()))
        }),
    )
    .await;
    let v3 = saved["version"].as_str().unwrap().to_owned();
    let event = next_json(&mut ws).await;
    assert_eq!(event["type"], "file_changed", "{event}");
    assert_eq!(event["version"], v3);

    // Exit through the relay and verify the session id is reclaimed.
    let exit_path = format!("{page_path}api/exit");
    let (status, _, _) = http(
        relay_port,
        "POST",
        &exit_path,
        &[("x-wedit-key", key), ("content-type", "application/json")],
        br#"{"reason":"saved"}"#.to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(next_json(&mut ws).await["type"], "shutdown");
    ws.send(WsMessage::text("shutdown_ack")).await.unwrap();
    let status = tokio::time::timeout(Duration::from_secs(8), wedit.wait())
        .await
        .expect("wedit did not exit")
        .unwrap();
    assert!(status.success(), "wedit exit status: {status}");
    wait_gone(relay_port, page_path).await;
    relay.kill().await.ok();
}

#[tokio::test]
async fn window_waits_for_consumption_and_wakes_on_disconnect() {
    use futures_util::FutureExt;
    use wedit_protocol::{flow, Frame, Kind};

    let (tx, mut wire) = tokio::sync::mpsc::channel(16);
    let (route, out, mut inbox) = flow(7, &tx);
    let send = || out.data(Kind::Body, Bytes::from_static(b"x"));
    for _ in 0..8 {
        send().await.unwrap();
        assert!(route.dispatch(wire.try_recv().unwrap()));
    }
    assert!(send().now_or_never().is_none());
    for _ in 0..4 {
        inbox.recv().await.unwrap();
    }
    assert!(wire.try_recv().is_err());
    inbox.recv().await.unwrap();
    let update = wire.try_recv().unwrap();
    assert!(matches!(update, Frame::WindowUpdate { stream: 7 }));
    assert!(route.dispatch(update));
    for _ in 0..4 {
        send().now_or_never().unwrap().unwrap();
    }
    let mut blocked = std::pin::pin!(send());
    assert!(blocked.as_mut().now_or_never().is_none());
    drop(route);
    assert!(blocked.now_or_never().unwrap().is_err());
}
