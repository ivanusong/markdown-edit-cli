use axum::body::Body;

use futures_util::{stream, SinkExt, StreamExt};
use http_body_util::BodyExt;
use hyper::{header, HeaderMap, Request, Uri};
use hyper_util::rt::TokioIo;
use std::{collections::HashMap, net::SocketAddr, time::Duration};
use tokio::{
    net::TcpStream,
    sync::{mpsc, watch},
    task::JoinSet,
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{
        client::IntoClientRequest,
        protocol::{CloseFrame, Role, WebSocketConfig},
        Error, Message,
    },
    MaybeTlsStream, WebSocketStream,
};
use wedit_protocol::{
    flow, header_pairs, Fragments, Frame, Inbox, Kind, Outbox, MAX_FRAME, RESUME_GRACE,
};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub struct Tunnel {
    url: String,
    token: Option<String>,
    local: SocketAddr,
    id: String,
    resume: String,
    socket: Socket,
}

async fn handshake(
    url: &str,
    token: Option<&str>,
    resume: Option<String>,
) -> Result<(Socket, String, String)> {
    let mut req = url.into_client_request()?;
    if let Some(token) = token {
        req.headers_mut()
            .insert(header::AUTHORIZATION, format!("Bearer {token}").parse()?);
    }
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME))
        .max_frame_size(Some(MAX_FRAME));
    let (mut socket, _) = connect_async_with_config(req, Some(config), true).await?;
    socket
        .send(Message::Binary(Frame::Hello { resume }.encode()?))
        .await?;
    let msg = socket
        .next()
        .await
        .ok_or("relay closed during handshake")??;
    let Message::Binary(bytes) = msg else {
        return Err("expected relay ready frame".into());
    };
    let Frame::Ready { id, resume } = Frame::decode(bytes)? else {
        return Err("invalid handshake".into());
    };
    if id.is_empty()
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    {
        return Err("invalid relay ID".into());
    }
    Ok((socket, id, resume))
}

pub async fn connect(
    base: &str,
    token: Option<&str>,
    local: SocketAddr,
) -> std::result::Result<(String, Tunnel), String> {
    let mut local = local;
    if local.ip().is_unspecified() {
        local.set_ip(if local.is_ipv4() {
            std::net::Ipv4Addr::LOCALHOST.into()
        } else {
            std::net::Ipv6Addr::LOCALHOST.into()
        });
    }
    let base = base.trim_end_matches('/');
    let uri = base.parse::<Uri>().map_err(|_| "invalid relay URL")?;
    if uri.host().is_none() || uri.query().is_some() || base.contains(['#', '@']) {
        return Err("invalid relay URL".into());
    }
    let url = match base.split_once("://") {
        Some(("http", rest)) => format!("ws://{rest}/_tunnel"),
        Some(("https", rest)) => format!("wss://{rest}/_tunnel"),
        _ => return Err("relay must use http:// or https://".into()),
    };
    let (socket, id, resume) = timeout(Duration::from_secs(10), handshake(&url, token, None))
        .await
        .map_err(|_| "relay handshake timed out")?
        .map_err(|e| e.to_string())?;
    Ok((
        format!("{base}/{id}/"),
        Tunnel {
            socket,
            id,
            resume,
            url,
            token: token.map(str::to_owned),
            local,
        },
    ))
}

fn permanent(err: &(dyn std::error::Error + 'static)) -> bool {
    match err.downcast_ref::<Error>() {
        Some(Error::Http(resp)) => matches!(resp.status().as_u16(), 401 | 403),
        Some(Error::Io(io)) => matches!(
            io.get_ref().and_then(|e| e.downcast_ref::<rustls::Error>()),
            Some(rustls::Error::InvalidCertificate(_))
        ),
        Some(Error::Tls(tokio_tungstenite::tungstenite::error::TlsError::Rustls(e))) => {
            matches!(**e, rustls::Error::InvalidCertificate(_))
        }
        _ => false,
    }
}

impl Tunnel {
    pub async fn run(
        mut self,
        mut shutdown: watch::Receiver<bool>,
    ) -> std::result::Result<(), String> {
        loop {
            let result = self.session(&mut shutdown).await;
            if *shutdown.borrow() {
                return Ok(());
            }
            let Err(err) = result else {
                return Err("relay replaced this tunnel".into());
            };
            tracing::warn!(%err, "tunnel interrupted");
            let mut last = err.to_string();
            let reconnect = async {
                let mut delay = Duration::from_millis(400);
                loop {
                    sleep(delay).await;
                    let attempt =
                        handshake(&self.url, self.token.as_deref(), Some(self.resume.clone()));
                    match timeout(Duration::from_secs(5), attempt).await {
                        Ok(Ok((socket, id, resume))) => {
                            if id != self.id {
                                return Err("relay ID changed".to_owned());
                            }
                            self.socket = socket;
                            self.resume = resume;
                            return Ok(());
                        }
                        Ok(Err(err)) if permanent(err.as_ref()) => return Err(err.to_string()),
                        Ok(Err(err)) => last = err.to_string(),
                        Err(_) => last = "relay handshake timed out".into(),
                    }
                    tracing::debug!(err=%last, "relay handshake failed; retrying");
                    delay = (delay * 2).min(Duration::from_secs(3));
                }
            };
            let result = tokio::select! {
                _ = shutdown.changed() => return Ok(()),
                result = timeout(RESUME_GRACE, reconnect) => result,
            };
            result.map_err(|_| format!("relay recovery timed out: {last}"))??;
        }
    }

    async fn send(&mut self, frame: Frame) -> Result<()> {
        let message = Message::Binary(frame.encode()?);
        timeout(Duration::from_secs(30), self.socket.send(message)).await??;
        Ok(())
    }

    async fn session(&mut self, shutdown: &mut watch::Receiver<bool>) -> Result<()> {
        let (tx, mut rx) = mpsc::channel::<Frame>(16);
        let mut streams = HashMap::new();
        let mut tasks = JoinSet::new();
        let mut heartbeat = tokio::time::interval(Duration::from_secs(10));
        let mut last = tokio::time::Instant::now();
        loop {
            let msg = tokio::select! {
                _ = shutdown.changed() => break,
                Some(frame) = rx.recv() => {
                    self.send(frame).await?;
                    continue;
                }
                _ = heartbeat.tick() => {
                    if last.elapsed() > Duration::from_secs(30) {return Err("no relay heartbeat".into())}
                    self.send(Frame::Ping).await?;
                    continue;
                }
                Some(result) = tasks.join_next() => {
                    if let Ok(id) = result { streams.remove(&id); }
                    continue;
                }
                msg = self.socket.next() => msg,
            };
            let msg = msg.ok_or("tunnel closed")??;
            let Message::Binary(bytes) = msg else {
                if matches!(msg, Message::Close(_)) {
                    return Err("tunnel closed".into());
                }
                continue;
            };
            last = tokio::time::Instant::now();
            match Frame::decode(bytes)? {
                Frame::Goodbye => return Ok(()),
                Frame::Ping => self.send(Frame::Pong).await?,
                Frame::Pong => {}
                Frame::Request {
                    stream,
                    method,
                    path,
                    headers,
                    ws,
                } => {
                    let (route, window, recv) = flow(stream, &tx);
                    let local = self.local;
                    let out = tx.clone();
                    let abort = tasks.spawn(async move {
                        let channel = Channel {
                            stream,
                            out,
                            window,
                        };
                        let result = channel
                            .forward(local, method, path, headers, ws, recv)
                            .await;
                        if let Err(err) = result {
                            tracing::debug!(%err, stream, "local request interrupted");
                            let _ = channel.out.send(Frame::Cancel { stream }).await;
                        }
                        stream
                    });
                    streams.insert(stream, (route, abort));
                }
                frame => {
                    let id = frame.stream().ok_or("invalid tunnel frame")?;
                    let Some((route, _)) = streams.get(&id) else {
                        continue;
                    };
                    let cancelled = matches!(frame, Frame::Cancel { .. });
                    if cancelled || !route.dispatch(frame) {
                        if let Some((_, task)) = streams.remove(&id) {
                            task.abort();
                        }
                        if !cancelled {
                            self.send(Frame::Cancel { stream: id }).await?;
                        }
                    }
                }
            }
        }
        if *shutdown.borrow() {
            // Once the last channel exits, rx closes. Bound the wait for incomplete uploads.
            drop(tx);
            let flush = async {
                while let Some(frame) = rx.recv().await {
                    self.send(frame).await?;
                }
                Result::Ok(())
            };
            if let Ok(result) = timeout(Duration::from_millis(500), flush).await {
                result?;
            }
            self.send(Frame::Goodbye).await?;
        }
        Ok(())
    }
}

struct Channel {
    stream: u32,
    out: mpsc::Sender<Frame>,
    window: Outbox,
}
impl Channel {
    async fn response(&self, status: u16, headers: &HeaderMap) -> Result<()> {
        let response = Frame::Response {
            stream: self.stream,
            status,
            headers: header_pairs(headers),
        };
        response.encode()?;
        self.out.send(response).await?;
        Ok(())
    }

    async fn end(&self, close: Option<CloseFrame>) -> Result<()> {
        let code = close.as_ref().map(|c| c.code.into());
        let reason = close.map(|c| c.reason.to_string()).unwrap_or_default();
        self.out
            .send(Frame::End {
                stream: self.stream,
                code,
                reason,
            })
            .await?;
        Ok(())
    }

    async fn forward(
        &self,
        local: SocketAddr,
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        ws: bool,
        recv: Inbox,
    ) -> Result<()> {
        let socket = TcpStream::connect(local).await?;
        let (mut sender, conn) =
            hyper::client::conn::http1::handshake(TokioIo::new(socket)).await?;
        tokio::spawn(conn.with_upgrades());
        let (mut req, recv) = if ws {
            let mut req = format!("ws://{local}/")
                .into_client_request()?
                .map(|_| Body::empty());
            *req.uri_mut() = path.parse()?;
            (req, Some(recv))
        } else {
            let data = stream::try_unfold(recv, |mut recv| async move {
                match recv.recv().await {
                    Some(Frame::Data(_, Kind::Body, bytes)) => Ok(Some((bytes, recv))),
                    Some(Frame::End { .. }) => Ok(None),
                    _ => Err(std::io::Error::other("request interrupted")),
                }
            });
            (
                Request::builder()
                    .method(method.as_str())
                    .uri(path)
                    .body(Body::from_stream(data))?,
                None,
            )
        };
        for (key, value) in headers {
            if !ws || key != "host" {
                req.headers_mut()
                    .append(header::HeaderName::try_from(key)?, value.parse()?);
            }
        }
        let response = sender.send_request(req).await?;
        self.response(response.status().as_u16(), response.headers())
            .await?;
        if let Some(recv) = recv.filter(|_| response.status() == 101) {
            let socket = TokioIo::new(hyper::upgrade::on(response).await?);
            let ws = WebSocketStream::from_raw_socket(socket, Role::Client, None).await;
            return self.websocket(ws, recv).await;
        }
        let mut body = response.into_body();
        while let Some(frame) = body.frame().await {
            if let Ok(bytes) = frame?.into_data() {
                self.window.data(Kind::Body, bytes).await?;
            }
        }
        self.end(None).await
    }

    async fn websocket(
        &self,
        mut ws: WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>,
        mut recv: Inbox,
    ) -> Result<()> {
        let mut fragments = Fragments::default();
        let mut pending = stream::FuturesUnordered::new();
        loop {
            tokio::select! {
                Some(result) = pending.next() => result?,
                msg = ws.next(), if pending.is_empty() => match msg.ok_or("editor disconnected")?? {
                    Message::Text(text) => pending.push(self.window.data(Kind::Text,text.into())),
                    Message::Binary(bytes) => pending.push(self.window.data(Kind::Binary,bytes)),
                    Message::Close(close) => {
                        // Tungstenite queued the reply while reading Close.
                        let _ = ws.flush().await;
                        return self.end(close).await;
                    }
                    _ => continue,
                },
                frame = recv.recv() => match frame {
                    Some(Frame::Data(_,kind,bytes)) => {
                        let Some(data) = fragments.push(kind, bytes)? else { continue };
                        let msg = if kind == Kind::Text {
                            Message::Text(data.try_into()?)
                        } else {
                            Message::Binary(data)
                        };
                        ws.send(msg).await?;
                    }
                    Some(Frame::End{code,reason,..}) => {
                        ws.close(code.map(|code| CloseFrame { code: code.into(), reason: reason.into() })).await?;
                        let _ = timeout(Duration::from_secs(1), ws.next()).await;
                        return Ok(());
                    }
                    _ => return Ok(()),
                }
            }
        }
    }
}
