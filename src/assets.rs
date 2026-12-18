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

pub fn serve_embedded(path: &str, headers: &HeaderMap) -> Response {
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let cache_control = cache_control_for(path);

    if let Some(file) = WEB_DIST.get_file(path) {
        return (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime.as_ref().to_string()),
                (header::CACHE_CONTROL, cache_control.to_string()),
            ],
            file.contents(),
        )
            .into_response();
    }

    let gz_path = format!("{path}.gz");
    let Some(gz_file) = WEB_DIST.get_file(&gz_path) else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };

    if accepts_gzip(headers) {
        return (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime.as_ref().to_string()),
                (header::CONTENT_ENCODING, "gzip".to_string()),
                (header::VARY, "Accept-Encoding".to_string()),
                (header::CACHE_CONTROL, cache_control.to_string()),
            ],
            gz_file.contents(),
        )
            .into_response();
    }

    let mut decoder = GzDecoder::new(gz_file.contents());
    let mut decoded = Vec::new();
    if std::io::Read::read_to_end(&mut decoder, &mut decoded).is_err() {
        return (StatusCode::INTERNAL_SERVER_ERROR, "failed to decode asset").into_response();
    }

    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime.as_ref().to_string()),
            (header::VARY, "Accept-Encoding".to_string()),
            (header::CACHE_CONTROL, cache_control.to_string()),
        ],
        decoded,
    )
        .into_response()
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
