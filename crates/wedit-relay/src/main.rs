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
use clap::Parser;
use futures_util::{stream, SinkExt, StreamExt};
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
    sync::mpsc,
    time::{sleep, timeout},
};
use wedit_protocol::{Fragments, Frame, Kind, MAX_FRAME, RESUME_GRACE, STREAM_STALL};

#[derive(Parser)]
struct Args {
    #[arg(long, default_value = "127.0.0.1:8080")]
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
    /// Tunnel receive timeout in seconds.
    #[arg(long, default_value_t = 90, value_parser = clap::value_parser!(u64).range(1..))]
    idle_timeout: u64,
}

struct Relay {
    args: Args,
    routes: Mutex<HashMap<String, Arc<Tunnel>>>,
}
struct Tunnel {
    secret: String,
    tx: mpsc::Sender<Frame>,
    streams: Mutex<HashMap<u32, mpsc::Sender<Frame>>>,
    next: AtomicU32,
}
struct Stream {
    tunnel: Arc<Tunnel>,
    id: u32,
    rx: mpsc::Receiver<Frame>,
}

impl Drop for Stream {
    fn drop(&mut self) {
        if self
            .tunnel
            .streams
            .lock()
            .unwrap()
            .remove(&self.id)
            .is_some()
        {
            let _ = self.tunnel.tx.try_send(Frame::Cancel { stream: self.id });
        }
    }
}

impl Stream {
    async fn send(&self, frame: Frame) -> Result<(), Status> {
        self.tunnel
            .tx
            .send(frame)
            .await
            .map_err(|_| Status::BAD_GATEWAY)
    }
    async fn data(&self, kind: Kind, bytes: bytes::Bytes) -> Result<(), Status> {
        for frame in Frame::data(self.id, kind, bytes) {
            self.send(frame).await?;
        }
        Ok(())
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    let args = Args::parse();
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
        .on_upgrade(move |socket| run(socket, relay))
}

fn random() -> String {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).expect("OS randomness unavailable");
    format!("{:032x}", u128::from_be_bytes(bytes))
}

async fn run(mut socket: WebSocket, relay: Arc<Relay>) {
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
            None => (random(), random()),
            Some(token) => {
                let Some((id, key)) = token.split_once(':') else {
                    return;
                };
                let Some(old) = routes.get(id).filter(|t| t.secret == key) else {
                    return;
                };
                if !old.tx.is_closed() {
                    let _ = old.tx.try_send(Frame::Goodbye);
                }
                (id.to_owned(), key.to_owned())
            }
        };
        let tunnel = Arc::new(Tunnel {
            secret,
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
                        let tx = {
                            let mut streams = tunnel.streams.lock().unwrap();
                            if matches!(frame, Frame::End { .. } | Frame::Cancel { .. }) {
                                streams.remove(&key)
                            } else {
                                streams.get(&key).cloned()
                            }
                        };
                        let Some(tx) = tx else { continue };
                        if matches!(timeout(STREAM_STALL, tx.send(frame)).await, Ok(Ok(()))) { continue }
                        tunnel.streams.lock().unwrap().remove(&key);
                        Frame::Cancel { stream: key }
                    }
                    Err(_) => break,
                }
            }
        };
        if matches!(frame, Frame::Goodbye) {
            break;
        }
        let Ok(bytes) = frame.encode() else { break };
        outgoing += bytes.len() as u64;
        if !matches!(
            timeout(idle, socket.send(Message::Binary(bytes))).await,
            Ok(Ok(()))
        ) {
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
    let path = suffix.to_owned();
    let ws = if path.split('?').next() == Some("/ws") {
        Some(
            WebSocketUpgrade::from_request_parts(&mut parts, &())
                .await
                .map_err(|_| Status::BAD_REQUEST)?,
        )
    } else {
        None
    };
    let limit = relay.args.max_body_size;
    if parts
        .headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<usize>().ok())
        .is_some_and(|n| n > limit)
    {
        return Err(Status::PAYLOAD_TOO_LARGE);
    }
    let headers = parts
        .headers
        .iter()
        .filter(|(k, _)| forward_header(k.as_str()))
        .map(|(k, v)| {
            (
                k.to_string(),
                String::from_utf8_lossy(v.as_bytes()).into_owned(),
            )
        })
        .collect();
    let stream = tunnel.next.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel(8);
    tunnel.streams.lock().unwrap().insert(stream, tx);
    let mut channel = Stream {
        tunnel,
        id: stream,
        rx,
    };
    channel
        .send(Frame::Request {
            stream,
            method: parts.method.to_string(),
            path,
            headers,
            ws: ws.is_some(),
        })
        .await?;
    if ws.is_none() {
        let mut data = body.into_data_stream();
        let mut remaining = limit;
        loop {
            let chunk = tokio::select! {
                _ = channel.tunnel.tx.closed() => return Err(Status::BAD_GATEWAY),
                chunk = data.next() => chunk,
            };
            let Some(chunk) = chunk else { break };
            let bytes = chunk.map_err(|_| Status::BAD_REQUEST)?;
            remaining = remaining
                .checked_sub(bytes.len())
                .ok_or(Status::PAYLOAD_TOO_LARGE)?;
            channel.data(Kind::Body, bytes).await?;
        }
        channel
            .send(Frame::End {
                stream,
                code: None,
                reason: String::new(),
            })
            .await?;
    }
    let Some(Frame::Response {
        status, headers, ..
    }) = timeout(
        Duration::from_secs(relay.args.idle_timeout),
        channel.rx.recv(),
    )
    .await
    .map_err(|_| Status::GATEWAY_TIMEOUT)?
    else {
        return Err(Status::BAD_GATEWAY);
    };
    if let Some(mut ws) = ws {
        if status != 101 {
            return Err(Status::from_u16(status).unwrap_or(Status::BAD_GATEWAY));
        }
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
        if forward_header(&name) {
            response = response.header(name, value);
        }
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

fn forward_header(name: &str) -> bool {
    !matches!(
        name,
        "connection"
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
}

async fn bridge(mut ws: WebSocket, channel: Stream) {
    let _ = bridge_messages(&mut ws, channel).await;
}
async fn bridge_messages(ws: &mut WebSocket, mut channel: Stream) -> Result<(), Status> {
    let mut fragments = Fragments::default();
    loop {
        tokio::select! {
            msg = ws.recv() => match msg {
                Some(Ok(Message::Text(text))) => channel.data(Kind::Text, text.into()).await?,
                Some(Ok(Message::Binary(data))) => channel.data(Kind::Binary, data).await?,
                Some(Ok(Message::Close(close))) => {
                    // Reading Close queues an automatic reply. Flush it before dropping the socket.
                    let _ = ws.flush().await;
                    let code = close.as_ref().map(|c| c.code);
                    let reason = close.map(|c| c.reason.to_string()).unwrap_or_default();
                    channel.send(Frame::End { stream: channel.id, code, reason }).await?;
                    channel.tunnel.streams.lock().unwrap().remove(&channel.id);
                    break;
                }
                Some(Ok(_)) => continue,
                _ => break,
            },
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
