use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

const BASE36_ALPHABET: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";

pub fn token<const N: usize>() -> String {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).expect("OS randomness unavailable");
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn base36<const LEN: usize>() -> String {
    // 252 = 36 * 7; reject bytes >= 252 to avoid modulo bias.
    const LIMIT: u8 = 252;
    let mut out = String::with_capacity(LEN);
    let mut buf = [0u8; 32];
    while out.len() < LEN {
        getrandom::fill(&mut buf).expect("OS randomness unavailable");
        for &b in &buf {
            if b < LIMIT {
                out.push(BASE36_ALPHABET[(b % 36) as usize] as char);
                if out.len() == LEN {
                    break;
                }
            }
        }
    }
    out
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

pub async fn authorize(State(expected): State<String>, req: Request, next: Next) -> Response {
    let key = if req.uri().path() == "/ws" {
        websocket_key(req.headers())
    } else {
        req.headers()
            .get("x-wedit-key")
            .and_then(|v| v.to_str().ok())
    };
    if key == Some(expected.as_str()) {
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

#[cfg(test)]
mod tests {
    use super::base36;

    #[test]
    fn base36_generates_lowercase_alphanumeric_id() {
        for _ in 0..64 {
            let value = base36::<10>();
            assert_eq!(value.len(), 10);
            assert!(value
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
        }
    }
}
