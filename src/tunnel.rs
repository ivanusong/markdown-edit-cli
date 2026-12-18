use axum::body::Body;
use bytes::Bytes;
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
        protocol::{CloseFrame, WebSocketConfig},
        Error, Message,
    },
    MaybeTlsStream, WebSocketStream,
};
use wedit_protocol::{Fragments, Frame, Kind, MAX_FRAME, RESUME_GRACE, STREAM_STALL};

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
    let Some(Ok(Message::Binary(bytes))) = socket.next().await else {
        return Err("relay closed during handshake".into());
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

impl Tunnel {
    pub async fn run(
        mut self,
        mut shutdown: watch::Receiver<bool>,
    ) -> std::result::Result<(), String> {
        loop {
            if let Err(err) = self.session(&mut shutdown).await {
                tracing::warn!(%err,"tunnel interrupted");
            }
            if *shutdown.borrow() {
                return Ok(());
            }
            let reconnect = async {
                loop {
                    sleep(Duration::from_millis(400)).await;
                    if let Ok((socket, id, resume)) =
                        handshake(&self.url, self.token.as_deref(), Some(self.resume.clone())).await
                    {
                        if id != self.id {
                            return Err("relay ID changed".to_owned());
                        }
                        self.socket = socket;
                        self.resume = resume;
                        return Ok(());
                    }
                }
            };
            tokio::select! {
                _ = shutdown.changed() => return Ok(()),
                result = timeout(RESUME_GRACE, reconnect) => result.map_err(|_|"relay recovery timed out")??,
            }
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
                    break;
                }
                continue;
            };
            last = tokio::time::Instant::now();
            match Frame::decode(bytes)? {
                Frame::Ping => self.send(Frame::Pong).await?,
                Frame::Pong => {}
                Frame::Request {
                    stream,
                    method,
                    path,
                    headers,
                    ws,
                } => {
                    let (send, recv) = mpsc::channel(8);
                    let local = self.local;
                    let out = tx.clone();
                    let abort = tasks.spawn(async move {
                        let channel = Channel { stream, out };
                        let result = if ws {
                            channel.websocket(local, path, headers, recv).await
                        } else {
                            channel.http(local, method, path, headers, recv).await
                        };
                        if let Err(err) = result {
                            tracing::debug!(%err, stream, "local request interrupted");
                            let _ = channel.out.send(Frame::Cancel { stream }).await;
                        }
                        stream
                    });
                    streams.insert(stream, (send, abort));
                }
                frame => {
                    let id = frame.stream().ok_or("invalid tunnel frame")?;
                    let Some((send, _)) = streams.get(&id) else {
                        continue;
                    };
                    // Leave room for scheduling bursts without stalling every other stream.
                    let cancelled = matches!(frame, Frame::Cancel { .. });
                    if cancelled || timeout(STREAM_STALL, send.send(frame)).await.is_err() {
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
}
impl Channel {
    async fn response(&self, status: u16, headers: &HeaderMap) -> Result<()> {
        let headers = headers
            .iter()
            .map(|(k, v)| {
                (
                    k.to_string(),
                    String::from_utf8_lossy(v.as_bytes()).into_owned(),
                )
            })
            .collect();
        self.out
            .send(Frame::Response {
                stream: self.stream,
                status,
                headers,
            })
            .await?;
        Ok(())
    }

    async fn data(&self, kind: Kind, bytes: Bytes) -> Result<()> {
        for frame in Frame::data(self.stream, kind, bytes) {
            self.out.send(frame).await?;
        }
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

    async fn http(
        &self,
        local: SocketAddr,
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        recv: mpsc::Receiver<Frame>,
    ) -> Result<()> {
        let socket = TcpStream::connect(local).await?;
        let (mut sender, conn) =
            hyper::client::conn::http1::handshake(TokioIo::new(socket)).await?;
        tokio::spawn(conn);
        let mut req = Request::builder().method(method.as_str()).uri(path);
        for (key, value) in headers {
            req = req.header(key, value);
        }
        let data = stream::try_unfold(recv, |mut recv| async move {
            match recv.recv().await {
                Some(Frame::Data(_, Kind::Body, bytes)) => Ok(Some((bytes, recv))),
                Some(Frame::End { .. }) => Ok(None),
                _ => Err(std::io::Error::other("request interrupted")),
            }
        });
        let response = sender
            .send_request(req.body(Body::from_stream(data))?)
            .await?;
        self.response(response.status().as_u16(), response.headers())
            .await?;
        let mut body = response.into_body();
        while let Some(frame) = body.frame().await {
            if let Ok(bytes) = frame?.into_data() {
                self.data(Kind::Body, bytes).await?;
            }
        }
        self.end(None).await
    }

    async fn websocket(
        &self,
        local: SocketAddr,
        path: String,
        headers: Vec<(String, String)>,
        mut recv: mpsc::Receiver<Frame>,
    ) -> Result<()> {
        let mut req = format!("ws://{local}{path}").into_client_request()?;
        for (key, value) in headers {
            if key != "host" {
                req.headers_mut()
                    .append(header::HeaderName::try_from(key)?, value.parse()?);
            }
        }
        let (mut ws, response) =
            match tokio_tungstenite::client_async(req, TcpStream::connect(local).await?).await {
                Ok(pair) => pair,
                Err(Error::Http(resp)) => {
                    return self.response(resp.status().as_u16(), resp.headers()).await
                }
                Err(err) => return Err(err.into()),
            };
        self.response(101, response.headers()).await?;
        let mut fragments = Fragments::default();
        loop {
            tokio::select! {
                msg = ws.next() => match msg.ok_or("editor disconnected")?? {
                    Message::Text(text) => self.data(Kind::Text,text.into()).await?,
                    Message::Binary(bytes) => self.data(Kind::Binary,bytes).await?,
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
