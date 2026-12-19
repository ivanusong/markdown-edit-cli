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
use web_editor_cli::protocol::Frame;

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
            if path != "/_tunnel" {
                assert_eq!(resp.headers()["sec-websocket-protocol"], "wedit");
            }
            Ok(ws)
        }
        Err(Error::Http(resp)) => {
            if path != "/_tunnel" {
                assert_eq!(resp.headers()["x-content-type-options"], "nosniff");
            }
            Err(resp.status())
        }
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

async fn next_frame(ws: &mut WebSocketStream<TcpStream>) -> Frame {
    let msg = ws.next().await.unwrap().unwrap();
    Frame::decode(msg.into_data()).unwrap()
}

async fn check_live_takeover(port: u16, local_html: Option<&str>) {
    let connect = |resume| async move {
        let mut ws = websocket(port, "/_tunnel", Some(("authorization", "Bearer test")))
            .await
            .unwrap();
        ws.send(WsMessage::Binary(Frame::Hello { resume }.encode().unwrap()))
            .await
            .unwrap();
        let Frame::Ready { id, resume } = next_frame(&mut ws).await else {
            panic!("expected Ready");
        };
        (ws, id, resume)
    };
    let (mut old, id, resume) = connect(None).await;
    assert_eq!(id.len(), 10);
    assert!(id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
    let (mut new, resumed_id, _) = connect(Some(resume)).await;
    assert_eq!(id, resumed_id);
    assert!(matches!(next_frame(&mut old).await, Frame::Goodbye));

    // This tunnel never replies. Only the built-in relay can serve these assets directly.
    if let Some(html) = local_html {
        let asset = html
            .split_once("./assets/")
            .unwrap()
            .1
            .split('"')
            .next()
            .unwrap();
        let url = format!("/{id}/assets/{asset}?v=1");
        // The relay must reject an oversized body before serving even a known asset.
        let headers = [("content-length", "104857601")];
        let res = http_pending(port, "GET", &url, &headers, vec![]).await;
        assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);

        for method in ["GET", "HEAD"] {
            let (status, headers, body) = tokio::time::timeout(
                Duration::from_secs(2),
                http(port, method, &url, &[("accept-encoding", "gzip")], vec![]),
            )
            .await
            .expect("asset was not served by the relay");
            assert_eq!(status, StatusCode::OK);
            assert_eq!(headers["content-encoding"], "gzip");
            assert!(headers["cache-control"]
                .to_str()
                .unwrap()
                .contains("immutable"));
            assert_eq!(headers["x-content-type-options"], "nosniff");
            assert_eq!(body.is_empty(), method == "HEAD");
        }
    }

    // An unknown hash with a query still goes through the tunnel.
    let unknown = "/assets/unknown-deadbeef.js?cache=1";
    let unknown_url = format!("/{id}{unknown}");
    tokio::select! {
        frame = next_frame(&mut new) => assert!(matches!(frame, Frame::Request { path, .. } if path == unknown)),
        _ = http_pending(port, "GET", &unknown_url, &[], vec![]) => panic!("unknown hashed asset bypassed tunnel"),
    }

    new.send(WsMessage::Binary(Frame::Goodbye.encode().unwrap()))
        .await
        .unwrap();
}

async fn spawn_wedit(dir: &std::path::Path, relay_port: u16, timeout: u64) -> (Child, String) {
    let config = dir.join("config.toml");
    std::fs::write(&config, "").unwrap();
    let timeout = timeout.to_string();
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
            &timeout,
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

async fn spawn_relay(extra_args: &[&str]) -> (Child, std::net::SocketAddr) {
    let mut relay = Command::new(env!("CARGO_BIN_EXE_wedit"))
        .arg("relay")
        .args(["--listen", "127.0.0.1:0", "--token", "test"])
        .args(extra_args)
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stderr = BufReader::new(relay.stderr.take().unwrap());
    let mut line = String::new();
    stderr.read_line(&mut line).await.unwrap();
    let event: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(event["event"], "listening", "{event}");
    let addr = event["addr"]
        .as_str()
        .unwrap()
        .parse::<std::net::SocketAddr>()
        .unwrap();
    tokio::spawn(async move {
        let mut sink = tokio::io::sink();
        let _ = tokio::io::copy(&mut stderr, &mut sink).await;
    });
    (relay, addr)
}

#[tokio::test]
async fn share_races_slow_relay_and_stops_after_first_success() {
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;
    use tokio::time::timeout;

    let slow = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let unused = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (_relay, addr) = spawn_relay(&[]).await;
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(
        &config,
        format!(
            r#"[[relays]]
url = "http://{}"
token = "first"
[[relays]]
url = "http://{addr}"
token = "test"
[[relays]]
url = "http://{}"
"#,
            slow.local_addr().unwrap(),
            unused.local_addr().unwrap()
        ),
    )
    .unwrap();
    let start = Instant::now();
    let mut child = Command::new(env!("CARGO_BIN_EXE_wedit"))
        .current_dir(dir.path())
        .env("WEDIT_CONFIG", config)
        .args(["notes.md", "--share", "--json", "--no-open", "--port", "0"])
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
    let limit = Duration::from_secs(4);
    let (mut pending, _) = timeout(limit, slow.accept()).await.unwrap().unwrap();
    let line = timeout(limit, stdout.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let ready: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert!(ready["relay_url"]
        .as_str()
        .unwrap()
        .starts_with(&format!("http://{addr}/")));
    assert!(start.elapsed() >= Duration::from_millis(300));
    let mut request = String::new();
    timeout(limit, pending.read_to_string(&mut request))
        .await
        .unwrap()
        .unwrap();
    assert!(request.contains("Bearer first"));
    assert!(timeout(Duration::from_millis(350), unused.accept())
        .await
        .is_err());
}

async fn stalled_upload(addr: std::net::SocketAddr, url: &str, key: &str) -> TcpStream {
    let path = url.parse::<hyper::Uri>().unwrap();
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let request = format!(
        "POST {}api/upload?filename=x.bin HTTP/1.1\r\nHost: {addr}\r\n\
         X-Wedit-Key: {key}\r\nContent-Length: 9999\r\n\r\nx",
        path.path()
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    stream
}

fn external_relay_addr() -> Option<std::net::SocketAddr> {
    let url = std::env::var("WEDIT_TEST_RELAY_URL").ok()?;
    let rest = url
        .strip_prefix("http://")
        .unwrap_or_else(|| panic!("WEDIT_TEST_RELAY_URL must be http://<host>:<port>"));
    Some(
        rest.trim_end_matches('/')
            .parse()
            .expect("WEDIT_TEST_RELAY_URL must be http://127.0.0.1:<port>"),
    )
}

#[tokio::test]
async fn relay_end_to_end() {
    tokio::time::timeout(Duration::from_secs(40), exercise_relay())
        .await
        .unwrap();
}

async fn exercise_relay() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("notes.md"), "# Hello\n").unwrap();
    let (addr, mut relay) = if let Some(addr) = external_relay_addr() {
        (addr, None)
    } else {
        let (relay, addr) = spawn_relay(&[]).await;
        (addr, Some(relay))
    };
    let relay_port = addr.port();

    // A stalled request must not keep an unopened share alive past its timeout.
    let (mut unopened, url) = spawn_wedit(dir.path(), relay_port, 2).await;
    let (base, key) = url.split_once('#').unwrap();
    let path = base.parse::<hyper::Uri>().unwrap().path().to_owned();
    let upload = stalled_upload(addr, base, key).await;
    let status = tokio::time::timeout(Duration::from_secs(5), unopened.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(status.success());
    wait_gone(relay_port, &path).await;
    drop(upload);

    // Stalled uploads hit the relay idle timeout, while a bad key is rejected
    // before the body stalls the request.
    let (mut idle_relay, idle_addr) = spawn_relay(&["--idle-timeout", "1"]).await;
    let (mut idle_wedit, idle_url) = spawn_wedit(dir.path(), idle_addr.port(), 10).await;
    let (idle_base, idle_key) = idle_url.split_once('#').unwrap();
    for (key, expected) in [(idle_key, "408"), ("wrong", "403")] {
        let upload = stalled_upload(idle_addr, idle_base, key).await;
        let mut line = String::new();
        BufReader::new(upload).read_line(&mut line).await.unwrap();
        assert_eq!(line.split_whitespace().nth(1), Some(expected), "{line}");
    }
    idle_wedit.kill().await.ok();
    idle_relay.kill().await.ok();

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
        // Complete the first reconnect upgrade but withhold Ready until the client retries.
        let (stalled, _) = proxy.accept().await.unwrap();
        let mut stalled = tokio_tungstenite::accept_async(stalled).await.unwrap();
        assert!(matches!(
            next_frame(&mut stalled).await,
            Frame::Hello { resume: Some(_) }
        ));
        let (second, _) = proxy.accept().await.unwrap();
        drop(stalled);
        resumed.send(()).unwrap();
        bridge(second).await;
    });
    let (mut wedit, share_url) = spawn_wedit(dir.path(), proxy_port, 2).await;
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
    let html = String::from_utf8_lossy(&body);
    assert!(html.contains("<body"));
    check_live_takeover(relay_port, relay.is_some().then_some(&html)).await;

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
    // JSON escaping pushes this header beyond the control frame limit.
    let large = "\\".repeat(135_000);
    let status = http(relay_port, "GET", page_path, &[("x-large", &large)], vec![])
        .await
        .0;
    assert_eq!(status, StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE);
    assert_eq!(
        http(relay_port, "GET", page_path, &[], vec![]).await.0,
        StatusCode::OK
    );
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
    if let Some(relay) = relay.as_mut() {
        relay.kill().await.ok();
    }
}

#[tokio::test]
async fn window_waits_for_consumption_and_wakes_on_disconnect() {
    use futures_util::FutureExt;
    use web_editor_cli::protocol::{flow, Kind};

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
