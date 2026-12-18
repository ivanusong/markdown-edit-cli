use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::{
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

pub fn token<const N: usize>() -> String {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).expect("OS randomness unavailable");
    URL_SAFE_NO_PAD.encode(bytes)
}

#[derive(Clone)]
pub struct Access {
    pub key: String,
    failures: Arc<Mutex<HashMap<IpAddr, (Instant, u8)>>>,
}

impl Access {
    pub fn new(key: String) -> Self {
        Self {
            key,
            failures: Default::default(),
        }
    }

    fn check(&self, ip: IpAddr, key: &str) -> Result<(), StatusCode> {
        // Check the budget before comparing keys, including for parallel HTTP and WS attempts.
        let mut failures = self.failures.lock().unwrap();
        failures.retain(|_, (start, _)| start.elapsed() < Duration::from_secs(1));
        if failures.get(&ip).is_some_and(|(_, count)| *count >= 10) {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        if key == self.key {
            return Ok(());
        }
        failures.entry(ip).or_insert_with(|| (Instant::now(), 0)).1 += 1;
        Err(StatusCode::FORBIDDEN)
    }
}

fn websocket_key(headers: &HeaderMap) -> Option<&str> {
    let host = headers.get(header::HOST)?.to_str().ok()?;
    let origin = headers.get(header::ORIGIN)?.to_str().ok()?;
    let authority = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))?;
    if !host.eq_ignore_ascii_case(authority) {
        return None;
    }
    let mut protocols = headers
        .get(header::SEC_WEBSOCKET_PROTOCOL)?
        .to_str()
        .ok()?
        .split(',')
        .map(str::trim);
    if protocols.next()? != "wedit" {
        return None;
    }
    protocols.next()?.strip_prefix("key.")
}

pub async fn authorize(
    State(access): State<Access>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
    next: Next,
) -> Response {
    let key = if req.uri().path() == "/ws" {
        websocket_key(req.headers())
    } else {
        req.headers()
            .get("x-wedit-key")
            .and_then(|v| v.to_str().ok())
    };
    let Some(key) = key else {
        return StatusCode::FORBIDDEN.into_response();
    };
    match access.check(peer.ip(), key) {
        Ok(()) => next.run(req).await,
        Err(StatusCode::TOO_MANY_REQUESTS) => {
            (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "1")]).into_response()
        }
        Err(status) => status.into_response(),
    }
}

pub async fn protect(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.entry(header::CONTENT_SECURITY_POLICY).or_insert(
        "frame-ancestors 'none'; object-src 'none'; base-uri 'none'"
            .parse()
            .unwrap(),
    );
    headers
        .entry(header::CACHE_CONTROL)
        .or_insert("no-store".parse().unwrap());
    response
}
