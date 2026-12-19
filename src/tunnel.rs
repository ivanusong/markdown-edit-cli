use axum::body::Body;
use base64::{engine::general_purpose::STANDARD, Engine};

use futures_util::{stream, stream::FuturesUnordered, SinkExt, StreamExt};
use http_body_util::BodyExt;
use hyper::{header, HeaderMap, Request, Uri};
use hyper_util::rt::TokioIo;
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::{mpsc, watch},
    task::JoinSet,
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    client_async_tls_with_config, connect_async_with_config,
    tungstenite::{
        client::IntoClientRequest,
        handshake::client::{Request as WsRequest, Response as WsResponse},
        protocol::{CloseFrame, Role, WebSocketConfig},
        Error, Message,
    },
    MaybeTlsStream, WebSocketStream,
};
use web_editor_cli::protocol::{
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

#[derive(Debug, Clone, PartialEq, Eq)]
struct Proxy {
    host: String,
    port: u16,
    /// Full `Proxy-Authorization` header value, when the proxy URL carries credentials.
    authorization: Option<String>,
}

fn normalized_host(host: &str) -> String {
    host.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

fn split_host_port(entry: &str) -> (&str, Option<u16>) {
    if let Some(rest) = entry.strip_prefix('[') {
        if let Some((host, tail)) = rest.split_once(']') {
            let port = tail.strip_prefix(':').and_then(|p| p.parse::<u16>().ok());
            if tail.is_empty() || port.is_some() {
                return (host, port);
            }
        }
    }
    if entry.matches(':').count() == 1 {
        if let Some((host, port)) = entry.split_once(':') {
            if let Ok(port) = port.parse::<u16>() {
                return (host, Some(port));
            }
        }
    }
    (entry, None)
}

fn no_proxy_matches(no_proxy: &str, host: &str, port: u16) -> bool {
    let host = normalized_host(host);
    for raw in no_proxy.split(',') {
        let entry = raw.trim();
        if entry.is_empty() {
            continue;
        }
        if entry == "*" {
            return true;
        }
        let entry = entry.to_ascii_lowercase();
        let (entry_host, entry_port) = split_host_port(&entry);
        if entry_port.is_some_and(|p| p != port) {
            continue;
        }
        let entry_host = normalized_host(entry_host);
        if entry_host.is_empty() {
            continue;
        }
        let suffix = entry_host.strip_prefix('.').unwrap_or(&entry_host);
        if host == suffix || host.ends_with(&format!(".{suffix}")) {
            return true;
        }
        if let (Ok(a), Ok(b)) = (host.parse::<IpAddr>(), suffix.parse::<IpAddr>()) {
            if a == b {
                return true;
            }
        }
    }
    false
}

fn percent_decode(input: &str) -> std::result::Result<Vec<u8>, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes
                .get(i + 1..i + 3)
                .and_then(|h| std::str::from_utf8(h).ok())
                .ok_or_else(|| "invalid percent-encoding in proxy credentials".to_string())?;
            let value = u8::from_str_radix(hex, 16)
                .map_err(|_| "invalid percent-encoding in proxy credentials".to_string())?;
            out.push(value);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    Ok(out)
}

fn parse_port(port: &str) -> std::result::Result<u16, String> {
    let port = port
        .parse::<u16>()
        .ok()
        .filter(|p| *p != 0)
        .ok_or_else(|| "invalid port in proxy URL".to_string())?;
    Ok(port)
}

fn parse_authority(
    authority: &str,
    default_port: u16,
) -> std::result::Result<(String, u16), String> {
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, tail) = rest
            .split_once(']')
            .ok_or_else(|| "missing ']' in proxy IPv6 host".to_string())?;
        let port = match tail {
            "" => default_port,
            tail => parse_port(tail.strip_prefix(':').ok_or("invalid proxy authority")?)?,
        };
        return Ok((host.to_owned(), port));
    }
    match authority.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') => Ok((host.to_owned(), parse_port(port)?)),
        _ => Ok((authority.to_owned(), default_port)),
    }
}

fn parse_proxy_url(raw: &str) -> std::result::Result<Proxy, String> {
    let raw = raw.trim();
    let (scheme, rest) = raw
        .split_once("://")
        .ok_or_else(|| "invalid proxy URL: expected http://host:port".to_string())?;
    if !scheme.eq_ignore_ascii_case("http") {
        return Err(format!(
            "unsupported proxy scheme {scheme:?}: only http:// proxies are supported"
        ));
    }
    let rest = rest.trim_end_matches('/');
    if rest.is_empty() || rest.contains(['/', '?', '#']) {
        return Err("invalid proxy URL".to_string());
    }
    let (userinfo, authority) = match rest.rsplit_once('@') {
        Some((userinfo, authority)) => (Some(userinfo), authority),
        None => (None, rest),
    };
    let authorization = match userinfo {
        Some(userinfo) => Some(format!(
            "Basic {}",
            STANDARD.encode(percent_decode(userinfo)?)
        )),
        None => None,
    };
    let (host, port) =
        parse_authority(authority, 80).map_err(|_| "invalid proxy URL".to_string())?;
    if host.is_empty() {
        return Err("invalid proxy URL".to_string());
    }
    Ok(Proxy {
        host,
        port,
        authorization,
    })
}

fn first_env<F: Fn(&str) -> Option<String>>(names: &[&str], get: &F) -> Option<String> {
    names
        .iter()
        .filter_map(|name| get(name))
        .map(|value| value.trim().to_owned())
        .find(|value| !value.is_empty())
}

fn proxy_for_uri<F>(uri: &Uri, get: &F) -> std::result::Result<Option<Proxy>, String>
where
    F: Fn(&str) -> Option<String>,
{
    let scheme = uri
        .scheme_str()
        .ok_or_else(|| "proxy resolution requires a URL scheme".to_string())?;
    let host = uri
        .host()
        .ok_or_else(|| "proxy resolution requires a URL host".to_string())?;
    let port = uri.port_u16().unwrap_or(match scheme {
        "wss" | "https" => 443,
        "ws" | "http" => 80,
        _ => return Err(format!("unsupported WebSocket scheme {scheme:?}")),
    });
    let no_proxy = ["NO_PROXY", "no_proxy"]
        .iter()
        .filter_map(|name| get(name))
        .filter(|value| !value.trim().is_empty())
        .collect::<Vec<_>>()
        .join(",");
    if no_proxy_matches(&no_proxy, host, port) {
        return Ok(None);
    }
    let names: &[&str] = match scheme {
        "wss" => &["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"],
        "ws" => &["http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"],
        other => return Err(format!("unsupported WebSocket scheme {other:?}")),
    };
    match first_env(names, get) {
        Some(raw) => parse_proxy_url(&raw).map(Some),
        None => Ok(None),
    }
}

fn format_host_port(host: &str, port: u16) -> String {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

async fn connect_via_proxy(uri: &Uri, proxy: &Proxy) -> std::result::Result<TcpStream, String> {
    let scheme = uri.scheme_str().unwrap_or("");
    let host = uri
        .host()
        .ok_or_else(|| "missing target host".to_string())?;
    let port = uri
        .port_u16()
        .unwrap_or(if scheme == "wss" { 443 } else { 80 });
    let target = format_host_port(host, port);
    let mut stream = TcpStream::connect((proxy.host.as_str(), proxy.port))
        .await
        .map_err(|err| {
            format!(
                "failed to connect to proxy {}:{}: {err}",
                proxy.host, proxy.port
            )
        })?;
    let _ = stream.set_nodelay(true);
    let mut request = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n");
    if let Some(authorization) = &proxy.authorization {
        request.push_str(&format!("Proxy-Authorization: {authorization}\r\n"));
    }
    request.push_str("\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|err| format!("failed to send proxy CONNECT: {err}"))?;
    stream
        .flush()
        .await
        .map_err(|err| format!("failed to flush proxy CONNECT: {err}"))?;

    const MAX_HEADER: usize = 8192;
    let mut response = Vec::new();
    let mut chunk = [0u8; 256];
    let header_end = loop {
        if let Some(pos) = response.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if response.len() >= MAX_HEADER {
            return Err("proxy CONNECT response headers too large".into());
        }
        let read = stream
            .read(&mut chunk)
            .await
            .map_err(|err| format!("failed to read proxy CONNECT response: {err}"))?;
        if read == 0 {
            return Err("proxy closed connection during CONNECT".into());
        }
        response.extend_from_slice(&chunk[..read]);
    };
    let head = std::str::from_utf8(&response[..header_end])
        .map_err(|_| "proxy CONNECT response is not valid UTF-8".to_string())?;
    let status_line = head.lines().next().unwrap_or("");
    let mut parts = status_line.split_whitespace();
    let version = parts.next().unwrap_or("");
    let status = parts.next().and_then(|s| s.parse::<u16>().ok());
    if !version.starts_with("HTTP/") || !matches!(status, Some(200..=299)) {
        return Err(format!("proxy CONNECT failed: {status_line}"));
    }
    Ok(stream)
}

async fn connect_with_proxy(
    req: WsRequest,
    config: WebSocketConfig,
    proxy: Proxy,
) -> Result<(Socket, WsResponse)> {
    let stream = connect_via_proxy(req.uri(), &proxy).await?;
    Ok(client_async_tls_with_config(req, stream, Some(config), None).await?)
}

async fn connect_ws(req: WsRequest, config: WebSocketConfig) -> Result<(Socket, WsResponse)> {
    let proxy = proxy_for_uri(req.uri(), &|name| std::env::var(name).ok())?;
    match proxy {
        Some(proxy) => connect_with_proxy(req, config, proxy).await,
        None => Ok(connect_async_with_config(req, Some(config), true).await?),
    }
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
    let (mut socket, _) = connect_ws(req, config).await?;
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

pub async fn connect_first(
    relays: &[crate::config::ShareConfig],
    local: SocketAddr,
) -> std::result::Result<(String, Tunnel), String> {
    if relays.is_empty() {
        return Err("no relay configured".into());
    }
    if relays.len() == 1 {
        let share = &relays[0];
        return connect(&share.base, share.token.as_deref(), local).await;
    }

    let mut inflight = FuturesUnordered::new();
    let mut pending = relays.iter().enumerate();
    let mut errors = vec![String::new(); relays.len()];
    loop {
        if let Some((i, relay)) = pending.next() {
            inflight.push(async move {
                (i, connect(&relay.base, relay.token.as_deref(), local).await)
            });
        }
        // Either a failure or the stagger timer starts the next candidate.
        tokio::select! {
            biased;
            result = inflight.next() => match result {
                Some((_, Ok(tunnel))) => return Ok(tunnel),
                Some((i, Err(err))) => errors[i] = format!("relay #{}: {err}", i + 1),
                None => return Err(errors.join("; ")),
            },
            _ = sleep(Duration::from_millis(300)), if pending.len() > 0 => {}
        }
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    fn fake_env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |name| map.get(name).cloned()
    }

    #[test]
    fn no_proxy_supports_wildcards_suffixes_ports_and_ips() {
        assert!(no_proxy_matches("*", "relay.wedit.app", 443));
        assert!(no_proxy_matches("relay.wedit.app", "relay.wedit.app", 443));
        assert!(no_proxy_matches("relay.wedit.app", "Relay.Wedit.App.", 443));
        assert!(no_proxy_matches(".wedit.app", "relay.wedit.app", 443));
        assert!(no_proxy_matches(".wedit.app", "wedit.app", 443));
        assert!(no_proxy_matches("wedit.app", "relay.wedit.app", 443));
        assert!(!no_proxy_matches("wedit.app", "badwedit.app", 443));
        assert!(!no_proxy_matches(
            "relay.wedit.app:8443",
            "relay.wedit.app",
            443
        ));
        assert!(no_proxy_matches(
            "relay.wedit.app:443",
            "relay.wedit.app",
            443
        ));
        assert!(no_proxy_matches("127.0.0.1, localhost", "127.0.0.1", 80));
        assert!(no_proxy_matches("127.0.0.1, localhost", "localhost", 80));
        assert!(no_proxy_matches("[::1]", "::1", 443));
        assert!(!no_proxy_matches("example.com", "relay.wedit.app", 443));
    }

    #[test]
    fn selects_proxy_from_environment_by_target_scheme() {
        let uri: Uri = "wss://relay.wedit.app/_tunnel".parse().unwrap();
        let env = fake_env(&[
            ("https_proxy", "http://127.0.0.1:7890"),
            ("http_proxy", "http://127.0.0.1:8888"),
        ]);
        let proxy = proxy_for_uri(&uri, &env).unwrap().unwrap();
        assert_eq!((proxy.host.as_str(), proxy.port), ("127.0.0.1", 7890));

        // Empty values are ignored and uppercase/all_proxy fallbacks still work.
        let env = fake_env(&[
            ("https_proxy", "  "),
            ("HTTPS_PROXY", ""),
            ("ALL_PROXY", "http://user%40x:p%3Ass@proxy.local:3128/"),
        ]);
        let proxy = proxy_for_uri(&uri, &env).unwrap().unwrap();
        assert_eq!(proxy.host, "proxy.local");
        assert_eq!(proxy.port, 3128);
        assert_eq!(
            proxy.authorization.as_deref(),
            Some(format!("Basic {}", STANDARD.encode("user@x:p:ss")).as_str())
        );

        let ws: Uri = "ws://relay.example.com/_tunnel".parse().unwrap();
        let env = fake_env(&[("http_proxy", "http://127.0.0.1:8888")]);
        assert_eq!(proxy_for_uri(&ws, &env).unwrap().unwrap().port, 8888);
    }

    #[test]
    fn no_proxy_bypasses_proxy_and_bad_scheme_is_rejected() {
        let uri: Uri = "wss://relay.wedit.app/_tunnel".parse().unwrap();
        let env = fake_env(&[
            ("https_proxy", "http://127.0.0.1:7890"),
            ("no_proxy", ".wedit.app"),
        ]);
        assert!(proxy_for_uri(&uri, &env).unwrap().is_none());

        let env = fake_env(&[("https_proxy", "socks5://127.0.0.1:1080")]);
        let err = proxy_for_uri(&uri, &env).unwrap_err();
        assert!(err.contains("unsupported proxy scheme"), "{err}");
    }

    async fn read_http_head(stream: &mut TcpStream) -> String {
        let mut buf = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            let n = stream.read(&mut byte).await.unwrap();
            assert!(n > 0, "connection closed before HTTP headers");
            buf.push(byte[0]);
            if buf.ends_with(b"\r\n\r\n") {
                return String::from_utf8(buf).unwrap();
            }
        }
    }

    #[tokio::test]
    async fn connects_through_local_http_connect_proxy_with_auth() {
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target.local_addr().unwrap();
        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        let expected_auth = format!("Basic {}", STANDARD.encode("user@x:p:ss"));

        let target_task = tokio::spawn(async move {
            let (stream, _) = target.accept().await.unwrap();
            let _ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        });
        let expected_auth_for_proxy = expected_auth.clone();
        let proxy_task = tokio::spawn(async move {
            let (mut incoming, _) = proxy_listener.accept().await.unwrap();
            let head = read_http_head(&mut incoming).await;
            let lower = head.to_ascii_lowercase();
            assert!(
                head.starts_with(&format!(
                    "CONNECT 127.0.0.1:{} HTTP/1.1\r\n",
                    target_addr.port()
                )),
                "{head}"
            );
            assert!(
                lower.contains(&format!(
                    "proxy-authorization: {}",
                    expected_auth_for_proxy.to_ascii_lowercase()
                )),
                "{head}"
            );
            let mut upstream = TcpStream::connect(target_addr).await.unwrap();
            incoming
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .unwrap();
            let _ = tokio::io::copy_bidirectional(&mut incoming, &mut upstream).await;
        });

        let proxy = parse_proxy_url(&format!(
            "http://user%40x:p%3Ass@127.0.0.1:{}",
            proxy_addr.port()
        ))
        .unwrap();
        assert_eq!(proxy.authorization.as_deref(), Some(expected_auth.as_str()));
        let url = format!("ws://127.0.0.1:{}/_tunnel", target_addr.port());
        let req = url.as_str().into_client_request().unwrap();
        let (socket, _) = connect_with_proxy(req, WebSocketConfig::default(), proxy)
            .await
            .unwrap();
        drop(socket);
        tokio::time::timeout(Duration::from_secs(3), target_task)
            .await
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), proxy_task)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn parse_proxy_url_errors_do_not_leak_credentials() {
        for bad in [
            "socks5://alice:s3cr3t@127.0.0.1:1080",
            "http://alice:s3cr3t@127.0.0.1:badport",
            "http://alice:s3cr3t@127.0.0.1:8080/path",
            "alice:s3cr3t@127.0.0.1:8080",
        ] {
            let err = parse_proxy_url(bad).unwrap_err();
            assert!(!err.contains("alice") && !err.contains("s3cr3t"), "{err}");
        }
    }
}
