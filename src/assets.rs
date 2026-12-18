use axum::{
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use flate2::read::GzDecoder;
use include_dir::{include_dir, Dir};

static WEB_DIST: Dir<'_> = include_dir!("$OUT_DIR/web_dist_embedded");

fn accepts_gzip(headers: &HeaderMap) -> bool {
    let Some(raw) = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };

    raw.split(',').any(|item| {
        let mut parts = item.trim().split(';');
        let encoding = parts.next().unwrap_or("").trim();
        if !encoding.eq_ignore_ascii_case("gzip") && !encoding.eq_ignore_ascii_case("x-gzip") {
            return false;
        }
        for param in parts {
            let param = param.trim();
            if let Some(q_val) = param
                .strip_prefix("q=")
                .or_else(|| param.strip_prefix("Q="))
            {
                if let Ok(q) = q_val.trim().parse::<f32>() {
                    return q > 0.0;
                }
            }
        }
        true
    })
}

fn cache_control_for(path: &str) -> &'static str {
    if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else if path == "index.html" {
        "no-cache"
    } else {
        "public, max-age=3600"
    }
}

pub fn serve_embedded(path: &str, headers: &HeaderMap) -> Option<Response> {
    let mut response = Response::builder()
        .header(
            header::CONTENT_TYPE,
            mime_guess::from_path(path).first_or_octet_stream().as_ref(),
        )
        .header(header::CACHE_CONTROL, cache_control_for(path));

    let body = if let Some(file) = WEB_DIST.get_file(path) {
        file.contents().into()
    } else {
        let gz = WEB_DIST.get_file(format!("{path}.gz"))?.contents();
        response = response.header(header::VARY, "Accept-Encoding");
        if accepts_gzip(headers) {
            response = response.header(header::CONTENT_ENCODING, "gzip");
            gz.into()
        } else {
            let mut decoded = Vec::new();
            if std::io::Read::read_to_end(&mut GzDecoder::new(gz), &mut decoded).is_err() {
                return Some(
                    (StatusCode::INTERNAL_SERVER_ERROR, "failed to decode asset").into_response(),
                );
            }
            decoded.into()
        }
    };
    Some(response.body(body).expect("valid embedded asset headers"))
}

#[test]
fn accepts_gzip_parses_header_and_q_values() {
    let mut h = HeaderMap::new();
    assert!(!accepts_gzip(&h));

    h.insert(
        header::ACCEPT_ENCODING,
        "br, gzip, deflate".parse().unwrap(),
    );
    assert!(accepts_gzip(&h));

    h.insert(header::ACCEPT_ENCODING, "gzip;q=0, br".parse().unwrap());
    assert!(!accepts_gzip(&h));

    h.insert(
        header::ACCEPT_ENCODING,
        "deflate, gzip;q=0.5".parse().unwrap(),
    );
    assert!(accepts_gzip(&h));
}
