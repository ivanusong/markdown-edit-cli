use axum::{
    body::Body,
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        FromRequestParts, Request, State,
    },
    http::{header, StatusCode as Status},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};

use futures_util::{stream, SinkExt, StreamExt};
use hyper::body::Body as _;
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    sync::{mpsc, Notify},
    time::{sleep, timeout},
};
use web_editor_cli::protocol::{
    flow, header_pairs, Fragments, Frame, Inbox, Kind, Outbox, Route, MAX_FRAME, RESUME_GRACE,
};

#[derive(clap::Args, Debug)]
pub struct Args {
    #[arg(long, default_value = "127.0.0.1:4201")]
    listen: String,
    /// External base URL for absolute redirects (otherwise relative).
    #[arg(long)]
    public_url: Option<String>,
    /// Require this Bearer token when registering tunnels.
    #[arg(long)]
    token: Option<String>,
    /// Request body limit in bytes.
    #[arg(long, default_value_t = 100 * 1024 * 1024)]
    max_body_size: usize,
    /// Idle timeout in seconds for tunnel traffic, upload reads and response headers.
    #[arg(long, default_value_t = 90, value_parser = clap::value_parser!(u64).range(1..))]
    idle_timeout: u64,
}

struct Relay {
    args: Args,
    routes: Mutex<HashMap<String, Arc<Tunnel>>>,
}
struct Tunnel {
    secret: String,
    replaced: Notify,
    tx: mpsc::Sender<Frame>,
    streams: Mutex<HashMap<u32, Route>>,
    next: AtomicU32,
}
struct Stream {
    tunnel: Arc<Tunnel>,
    id: u32,
    rx: Inbox,
    out: Outbox,
}

impl Drop for Stream {
    fn drop(&mut self) {
        if self
            .tunnel
            .streams
            .lock()
            .unwrap()
            .remove(&self.id)
            .is_none()
        {
            return;
        }
        // A lost cancel would leave the peer waiting forever on an exhausted window.
        let cancel = Frame::Cancel { stream: self.id };
        if let Err(mpsc::error::TrySendError::Full(frame)) = self.tunnel.tx.try_send(cancel) {
            let tx = self.tunnel.tx.clone();
            tokio::spawn(async move {
                let _ = tx.send(frame).await;
            });
        }
    }
}

pub async fn run(args: Args) -> std::io::Result<()> {
    let listener = tokio::net::TcpListener::bind(&args.listen).await?;
    eprintln!(
        "{}",
        json!({"event":"listening","addr":listener.local_addr()?.to_string()})
    );
    let app = Router::new()
        .route("/_tunnel", get(register))
        .fallback(forward)
        .with_state(Arc::new(Relay {
            args,
            routes: Mutex::default(),
        }));
    axum::serve(listener, app).await
}

async fn register(
    State(relay): State<Arc<Relay>>,
    headers: axum::http::HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if let Some(token) = &relay.args.token {
        if headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            != Some(token)
        {
            return Status::UNAUTHORIZED.into_response();
        }
    }
    ws.max_message_size(MAX_FRAME)
        .max_frame_size(MAX_FRAME)
        .on_upgrade(move |socket| run_tunnel(socket, relay))
}

fn random() -> String {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).expect("OS randomness unavailable");
    format!("{:032x}", u128::from_be_bytes(bytes))
}

async fn run_tunnel(mut socket: WebSocket, relay: Arc<Relay>) {
    let idle = Duration::from_secs(relay.args.idle_timeout);
    let Ok(Some(Ok(Message::Binary(raw)))) = timeout(idle, socket.recv()).await else {
        return;
    };
    let Ok(Frame::Hello { resume }) = Frame::decode(raw) else {
        return;
    };
    let (tx, mut rx) = mpsc::channel(16);
    let (id, tunnel) = {
        let mut routes = relay.routes.lock().unwrap();
        let (id, secret) = match &resume {
            None => {
                let id = loop {
                    let candidate = crate::access::base36::<10>();
                    if !routes.contains_key(&candidate) {
                        break candidate;
                    }
                };
                (id, random())
            }
            Some(token) => {
                let Some((id, key)) = token.split_once(':') else {
                    return;
                };
                let Some(old) = routes.get(id).filter(|t| t.secret == key) else {
                    return;
                };
                old.replaced.notify_one();
                (id.to_owned(), key.to_owned())
            }
        };
        let tunnel = Arc::new(Tunnel {
            secret,
            replaced: Notify::new(),
            tx,
            streams: Mutex::default(),
            next: AtomicU32::new(1),
        });
        routes.insert(id.clone(), tunnel.clone());
        (id, tunnel)
    };
    let ready = Frame::Ready {
        id: id.clone(),
        resume: format!("{id}:{}", tunnel.secret),
    };
    eprintln!(
        "{}",
        json!({"event":"connected","id":id,"resumed":resume.is_some()})
    );
    let mut incoming = 0u64;
    let mut outgoing = 0u64;
    let mut heartbeat = tokio::time::interval_at(tokio::time::Instant::now() + idle / 3, idle / 3);
    let mut last = tokio::time::Instant::now();
    let mut goodbye = false;
    tunnel.tx.try_send(ready).unwrap();
    loop {
        let frame = tokio::select! {
            _ = tunnel.replaced.notified() => Frame::Goodbye,
            Some(frame) = rx.recv() => frame,
            _ = heartbeat.tick() => {
                if last.elapsed() >= idle { break }
                Frame::Ping
            }
            msg = socket.recv() => {
                let Some(Ok(msg)) = msg else { break };
                let Message::Binary(raw) = msg else {
                    if matches!(msg, Message::Close(_)) { break }
                    continue;
                };
                incoming += raw.len() as u64;
                last = tokio::time::Instant::now();
                match Frame::decode(raw) {
                    Ok(Frame::Goodbye) => { goodbye = true; break }
                    Ok(Frame::Ping) => Frame::Pong,
                    Ok(Frame::Pong) => continue,
                    Ok(frame) => {
                        let Some(key) = frame.stream() else { break };
                        let mut streams = tunnel.streams.lock().unwrap();
                        let Some(route) = streams.get(&key) else { continue };
                        let finished = matches!(frame, Frame::End { .. } | Frame::Cancel { .. });
                        let delivered = route.dispatch(frame);
                        if finished || !delivered { streams.remove(&key); }
                        if delivered { continue }
                        Frame::Cancel { stream: key }
                    }
                    Err(_) => break,
                }
            }
        };
        goodbye = matches!(frame, Frame::Goodbye);
        let Ok(bytes) = frame.encode() else { break };
        outgoing += bytes.len() as u64;
        if !matches!(
            timeout(idle, socket.send(Message::Binary(bytes))).await,
            Ok(Ok(()))
        ) || goodbye
        {
            break;
        }
    }
    drop(socket);
    drop(rx);
    tunnel.streams.lock().unwrap().clear();
    eprintln!(
        "{}",
        json!({"event":"disconnected","id":id,"bytes_in":incoming,"bytes_out":outgoing,"goodbye":goodbye})
    );
    if !goodbye {
        sleep(RESUME_GRACE).await;
    }
    // A resumed connection owns a new entry under the same public ID.
    let mut routes = relay.routes.lock().unwrap();
    if routes.get(&id).is_some_and(|t| Arc::ptr_eq(t, &tunnel)) {
        routes.remove(&id);
    }
}

// Apply at the public HTTP boundary in both directions, including peer-supplied headers.
fn forward_headers(mut headers: Vec<(String, String)>) -> Vec<(String, String)> {
    let hop: std::collections::HashSet<_> = headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("connection"))
        .flat_map(|(_, value)| {
            value
                .split(',')
                .map(|name| name.trim().to_ascii_lowercase())
        })
        .collect();
    headers.retain_mut(|(name, _)| {
        name.make_ascii_lowercase();
        !hop.contains(name)
            && !matches!(
                name.as_str(),
                "connection"
                    | "proxy-connection"
                    | "upgrade"
                    | "keep-alive"
                    | "transfer-encoding"
                    | "te"
                    | "trailer"
                    | "proxy-authorization"
                    | "proxy-authenticate"
                    | "sec-websocket-extensions"
                    | "sec-websocket-version"
                    | "sec-websocket-accept"
                    | "sec-websocket-key"
            )
    });
    headers
}

async fn forward(State(relay): State<Arc<Relay>>, req: Request) -> Result<Response, Status> {
    let (mut parts, body) = req.into_parts();
    let path = parts
        .uri
        .path()
        .strip_prefix('/')
        .ok_or(Status::BAD_REQUEST)?;
    let id = path.split('/').next().unwrap();
    let tunnel = relay
        .routes
        .lock()
        .unwrap()
        .get(id)
        .cloned()
        .ok_or(Status::NOT_FOUND)?;
    if tunnel.tx.is_closed() {
        return Err(Status::SERVICE_UNAVAILABLE);
    }
    let suffix = &parts.uri.path_and_query().unwrap().as_str()[id.len() + 1..];
    if !suffix.starts_with('/') {
        let base = relay
            .args
            .public_url
            .as_deref()
            .unwrap_or("")
            .trim_end_matches('/');
        return Ok((
            Status::FOUND,
            [(header::LOCATION, format!("{base}/{id}/{suffix}"))],
        )
            .into_response());
    }
    let limit = relay.args.max_body_size;
    if body.size_hint().lower() > limit as u64 {
        return Err(Status::PAYLOAD_TOO_LARGE);
    }

    // Only immutable build assets are interchangeable across editor versions.
    let target = suffix.split('?').next().unwrap();
    if matches!(
        parts.method,
        axum::http::Method::GET | axum::http::Method::HEAD
    ) && body.is_end_stream()
        && target.starts_with("/assets/")
        && !target.ends_with(".gz")
    {
        if let Some(response) = crate::assets::serve_embedded(&target[1..], &parts.headers) {
            return Ok(crate::access::protect(response).await);
        }
    }
    let path = suffix.to_owned();
    let ws = if target == "/ws" {
        Some(
            WebSocketUpgrade::from_request_parts(&mut parts, &())
                .await
                .map_err(|_| Status::BAD_REQUEST)?,
        )
    } else {
        None
    };
    let stream = tunnel.next.fetch_add(1, Ordering::Relaxed);
    let mut request = Frame::Request {
        stream,
        method: parts.method.to_string(),
        path,
        headers: forward_headers(header_pairs(&parts.headers)),
        ws: ws.is_some(),
    };
    // Reject oversized metadata before registering a stream on the shared tunnel.
    if request.encode().is_err() {
        if let Frame::Request { headers, .. } = &mut request {
            headers.clear();
        }
        return Err(if request.encode().is_err() {
            Status::URI_TOO_LONG
        } else {
            Status::REQUEST_HEADER_FIELDS_TOO_LARGE
        });
    }
    let (route, out, rx) = flow(stream, &tunnel.tx);
    tunnel.streams.lock().unwrap().insert(stream, route);
    let mut channel = Stream {
        tunnel,
        id: stream,
        rx,
        out,
    };
    let tx = &channel.tunnel.tx;
    tx.send(request).await.map_err(|_| Status::BAD_GATEWAY)?;
    let idle = Duration::from_secs(relay.args.idle_timeout);
    let upload = async {
        let mut data = body.into_data_stream();
        let mut remaining = limit;
        while let Some(chunk) = timeout(idle, data.next())
            .await
            .map_err(|_| Status::REQUEST_TIMEOUT)?
        {
            let bytes = chunk.map_err(|_| Status::BAD_REQUEST)?;
            remaining = remaining
                .checked_sub(bytes.len())
                .ok_or(Status::PAYLOAD_TOO_LARGE)?;
            channel
                .out
                .data(Kind::Body, bytes)
                .await
                .map_err(|_| Status::BAD_GATEWAY)?;
        }
        tx.send(Frame::End {
            stream,
            code: None,
            reason: String::new(),
        })
        .await
        .map_err(|_| Status::BAD_GATEWAY)
    };
    // Local wedit may reject an upload before consuming any of its body.
    let response = tokio::select! {
        biased;
        response = channel.rx.recv() => response,
        _ = sleep(idle), if ws.is_some() => return Err(Status::GATEWAY_TIMEOUT),
        result = upload, if ws.is_none() => {
            result?;
            timeout(idle, channel.rx.recv()).await.map_err(|_| Status::GATEWAY_TIMEOUT)?
        }
    };
    let Some(Frame::Response {
        status, headers, ..
    }) = response
    else {
        return Err(Status::BAD_GATEWAY);
    };
    let headers = forward_headers(headers);
    if let Some(mut ws) = ws.filter(|_| status == 101) {
        if let Some((_, protocol)) = headers
            .into_iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("sec-websocket-protocol"))
        {
            ws = ws.protocols([protocol]);
        }
        return Ok(ws.on_upgrade(move |socket| bridge(socket, channel)));
    }
    let mut response = Response::builder().status(status);
    for (name, value) in headers {
        response = response.header(name, value);
    }
    let data = stream::try_unfold(channel, |mut channel| async move {
        match channel.rx.recv().await {
            Some(Frame::Data(_, Kind::Body, data)) => Ok(Some((data, channel))),
            Some(Frame::End { .. }) => Ok(None),
            _ => Err(std::io::Error::other("tunnel stream interrupted")),
        }
    });
    response
        .body(Body::from_stream(data))
        .map_err(|_| Status::BAD_GATEWAY)
}

async fn bridge(mut ws: WebSocket, channel: Stream) {
    let _ = bridge_messages(&mut ws, channel).await;
}
async fn bridge_messages(ws: &mut WebSocket, mut channel: Stream) -> Result<(), Status> {
    let mut fragments = Fragments::default();
    // Poll one outbound message alongside incoming frames to avoid duplex deadlock.
    let mut pending = stream::FuturesUnordered::new();
    loop {
        tokio::select! {
            msg = ws.recv(), if pending.is_empty() => match msg {
                Some(Ok(Message::Text(text))) => pending.push(channel.out.data(Kind::Text,text.into())),
                Some(Ok(Message::Binary(data))) => pending.push(channel.out.data(Kind::Binary,data)),
                Some(Ok(Message::Close(close))) => {
                    // Reading Close queues an automatic reply. Flush it before dropping the socket.
                    let _ = ws.flush().await;
                    let code = close.as_ref().map(|c| c.code);
                    let reason = close.map(|c| c.reason.to_string()).unwrap_or_default();
                    channel.tunnel.tx.send(Frame::End { stream: channel.id, code, reason }).await.map_err(|_|Status::BAD_GATEWAY)?;
                    channel.tunnel.streams.lock().unwrap().remove(&channel.id);
                    break;
                }
                Some(Ok(_)) => continue,
                _ => break,
            },
            Some(result) = pending.next() => result.map_err(|_| Status::BAD_GATEWAY)?,
            frame = channel.rx.recv() => {
                let message = match frame {
                    Some(Frame::Data(_, kind, bytes)) => {
                        let Some(data) = fragments.push(kind, bytes).map_err(|_| Status::BAD_GATEWAY)? else { continue };
                        if kind == Kind::Text {
                            Message::Text(data.try_into().map_err(|_| Status::BAD_GATEWAY)?)
                        } else {
                            Message::Binary(data)
                        }
                    }
                    Some(Frame::End { code, reason, .. }) => {
                        let close = code.map(|code| CloseFrame { code, reason: reason.into() });
                        if ws.send(Message::Close(close)).await.is_ok() {
                            let _ = timeout(Duration::from_secs(1), ws.recv()).await;
                        }
                        break;
                    }
                    _ => break,
                };
                if ws.send(message).await.is_err() { break }
            }
        }
    }
    Ok(())
}

#[test]
fn strips_connection_options_but_preserves_websocket_protocol() {
    let headers = [
        ("Connection", "keep-alive, X-Hop"),
        ("connection", "X-Other"),
        ("x-hop", "a"),
        ("X-Other", "b"),
        ("Proxy-Connection", "close"),
        ("Sec-WebSocket-Protocol", "wedit"),
    ]
    .map(|(k, v)| (k.to_owned(), v.to_owned()));
    assert_eq!(
        forward_headers(headers.into()),
        [("sec-websocket-protocol".into(), "wedit".into())]
    );
}
