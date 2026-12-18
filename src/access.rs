use axum::{
    extract::{Request, State},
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
}

impl Access {
    pub fn new(key: String) -> Self {
        Self { key }
    }
}

fn websocket_key(headers: &HeaderMap) -> Option<&str> {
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

pub async fn authorize(State(access): State<Access>, req: Request, next: Next) -> Response {
    let key = if req.uri().path() == "/ws" {
        websocket_key(req.headers())
    } else {
        req.headers()
            .get("x-wedit-key")
            .and_then(|v| v.to_str().ok())
    };
    if key == Some(access.key.as_str()) {
        next.run(req).await
    } else {
        StatusCode::FORBIDDEN.into_response()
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
