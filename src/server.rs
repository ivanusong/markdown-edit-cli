use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use axum::body::Bytes;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use flate2::read::GzDecoder;
use include_dir::{include_dir, Dir};
use notify::RecommendedWatcher;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{broadcast, Notify, RwLock};
use tracing::{debug, error, info, warn};

const MAX_BODY_BYTES: usize = 100 * 1024 * 1024;
const SESSION_HEADER: &str = "x-mde-session";
const UNEXPECTED_DISCONNECT_GRACE_MS: u64 = 15_000;
const WS_CLOSE_SESSION_MISMATCH: u16 = 4001;

static WEB_DIST: Dir<'_> = include_dir!("$OUT_DIR/web_dist_embedded");

pub fn new_session_id() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let mut h1 = RandomState::new().build_hasher();
    h1.write_u32(std::process::id());
    h1.write_usize(COUNTER.fetch_add(1, Ordering::Relaxed));
    h1.write_u64(system_time_to_ms(SystemTime::now()));
    let mut h2 = RandomState::new().build_hasher();
    h2.write_u64(h1.finish());
    format!("{:016x}{:016x}", h1.finish(), h2.finish())
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsEvent {
    FileChanged {
        version: String,
    },
    Cursor {
        line: usize,
        total_lines: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
}

#[derive(Deserialize)]
struct PostCursorRequest {
    line: usize,
    total_lines: usize,
    text: Option<String>,
}

#[derive(Clone)]
pub struct AppState {
    pub session_id: String,
    pub file_path: PathBuf,
    pub base_dir: PathBuf,
    pub filename: String,
    pub saved_changes: Arc<AtomicBool>,
    pub unconfirmed_close: Arc<AtomicBool>,
    pub last_version: Arc<RwLock<String>>,
    pub events_tx: broadcast::Sender<WsEvent>,
    pub watcher: Arc<Mutex<Option<RecommendedWatcher>>>,
    pub active_ws_clients: Arc<AtomicUsize>,
    pub shutdown_notify: Arc<Notify>,
    pub auto_exit_on_close: bool,
    pub close_grace_ms: u64,
    pub assets_dir: String,
    pub font_family: Option<String>,
    pub font_size: Option<u16>,
    pub line_height: Option<f32>,
    pub content_width: Option<u16>,
    pub text_align: Option<String>,
    pub theme: Option<String>,
    pub custom_css: Option<PathBuf>,
}

#[derive(Clone, Debug, Serialize)]
pub struct FileConfigResponse {
    pub font_family: Option<String>,
    pub font_size: Option<u16>,
    pub line_height: Option<f32>,
    pub content_width: Option<u16>,
    pub text_align: Option<String>,
    pub has_theme: bool,
    pub has_custom_css: bool,
}

#[derive(Serialize)]
struct GetFileResponse {
    session_id: String,
    version: String,
    path: String,
    filename: String,
    content: String,
    mtime_ms: u64,
    config: FileConfigResponse,
}

#[derive(Deserialize)]
struct WsQuery {
    session: Option<String>,
}

#[derive(Deserialize)]
struct AssetQuery {
    s: Option<String>,
}

#[derive(Deserialize)]
struct UploadQuery {
    filename: Option<String>,
}

#[derive(Serialize)]
struct UploadResponse {
    url: String,
    filename: String,
    bytes: usize,
}

#[derive(Deserialize)]
struct PutFileRequest {
    base_version: String,
    content: String,
}

#[derive(Serialize)]
struct PutFileResponse {
    version: String,
    ok: bool,
    mtime_ms: u64,
    bytes: usize,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/file",
            get(get_file)
                .put(put_file)
                .layer(DefaultBodyLimit::max(MAX_BODY_BYTES)),
        )
        .route(
            "/api/upload",
            post(upload_asset).layer(DefaultBodyLimit::max(MAX_BODY_BYTES)),
        )
        .route("/api/assets/{*path}", get(get_asset))
        .route("/api/cursor", post(post_cursor))
        .route("/api/theme.css", get(get_theme_css))
        .route("/api/custom.css", get(get_custom_css))
        .route("/ws", get(ws_handler))
        .route("/", get(serve_index))
        .route("/{*path}", get(serve_static))
        .with_state(state)
}

pub fn system_time_to_ms(t: SystemTime) -> u64 {
    t.duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub async fn read_file_with_mtime(path: &Path) -> std::io::Result<Option<(String, u64)>> {
    match tokio::fs::read_to_string(path).await {
        Ok(content) => {
            let mtime_ms = tokio::fs::metadata(path)
                .await
                .and_then(|m| m.modified())
                .map(system_time_to_ms)
                .unwrap_or(0);
            Ok(Some((content, mtime_ms)))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn json_error(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(ErrorResponse { error: msg.into() })).into_response()
}

fn check_session_header(
    headers: &HeaderMap,
    expected: &str,
    required: bool,
) -> Result<(), Response> {
    match headers.get(SESSION_HEADER).and_then(|v| v.to_str().ok()) {
        Some(actual) if actual == expected => Ok(()),
        Some(_) => Err(json_error(StatusCode::GONE, "session mismatch")),
        None if required => Err(json_error(StatusCode::GONE, "missing session id")),
        None => Ok(()),
    }
}

async fn get_file(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(resp) = check_session_header(&headers, &state.session_id, false) {
        return resp;
    }

    let (content, mtime_ms, version) = match read_file_with_mtime(&state.file_path).await {
        Ok(Some((content, mtime))) => {
            let version = version(&content);
            (content, mtime, version)
        }
        Ok(None) => (String::new(), 0, "missing".to_owned()),
        Err(err) => {
            error!(path = %state.file_path.display(), error = %err, "failed to read file");
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
        }
    };

    info!(
        path = %state.file_path.display(),
        bytes = content.len(),
        mtime_ms,
        "read file"
    );

    Json(GetFileResponse {
        session_id: state.session_id,
        version,
        path: state.file_path.display().to_string(),
        filename: state.filename,
        content,
        mtime_ms,
        config: FileConfigResponse {
            font_family: state.font_family,
            font_size: state.font_size,
            line_height: state.line_height,
            content_width: state.content_width,
            text_align: state.text_align,
            has_theme: state.theme.is_some(),
            has_custom_css: state.custom_css.is_some(),
        },
    })
    .into_response()
}

async fn post_cursor(
    State(state): State<AppState>,
    Json(req): Json<PostCursorRequest>,
) -> StatusCode {
    let _ = state.events_tx.send(WsEvent::Cursor {
        line: req.line.max(1),
        total_lines: req.total_lines.max(1),
        text: req.text,
    });
    StatusCode::NO_CONTENT
}

fn css_response(css: String) -> Response {
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/css; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        css,
    )
        .into_response()
}

async fn get_theme_css(State(state): State<AppState>) -> Response {
    let Some(spec) = state.theme.as_deref() else {
        return css_response(String::new());
    };
    match crate::theme::load_theme_css(spec).await {
        Ok(css) => css_response(css),
        Err(err) => {
            warn!(theme = %spec, error = %err, "failed to load theme");
            css_response(String::new())
        }
    }
}

async fn get_custom_css(State(state): State<AppState>) -> Response {
    let Some(path) = state.custom_css.as_ref() else {
        return css_response(String::new());
    };
    match tokio::fs::read_to_string(path).await {
        Ok(css) => css_response(css),
        Err(err) => {
            warn!(path = %path.display(), error = %err, "failed to read custom_css");
            css_response(String::new())
        }
    }
}

pub fn version(content: &str) -> String {
    use std::hash::{DefaultHasher, Hasher};
    let mut hash = DefaultHasher::new();
    hash.write(content.as_bytes());
    format!("{:016x}", hash.finish())
}

// Prepare the replacement before checking the base so a slow sync cannot hide an external edit.
fn replace_file(path: &Path, req: &PutFileRequest) -> std::io::Result<bool> {
    use std::io::{ErrorKind, Write};
    let target = match std::fs::canonicalize(path) {
        Ok(target) => target,
        Err(err) if err.kind() == ErrorKind::NotFound && !path.is_symlink() => path.to_owned(),
        Err(err) => return Err(err),
    };
    let parent = target.parent().unwrap();
    if req.base_version == "missing" {
        std::fs::create_dir_all(parent)?;
    } else if !parent.exists() {
        return Ok(false);
    }
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(req.content.as_bytes())?;
    match std::fs::metadata(&target) {
        Ok(meta) => {
            if meta.permissions().readonly() {
                return Err(ErrorKind::PermissionDenied.into());
            }
            tmp.as_file().set_permissions(meta.permissions())?;
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }
    tmp.as_file().sync_all()?;
    if req.base_version == "missing" {
        return match tmp.persist_noclobber(&target) {
            Ok(_) => Ok(true),
            Err(err) if err.error.kind() == ErrorKind::AlreadyExists => Ok(false),
            Err(err) => Err(err.error),
        };
    }
    match std::fs::read_to_string(&target) {
        Ok(content) if version(&content) == req.base_version => {
            tmp.persist(&target)?;
            Ok(true)
        }
        Ok(_) => Ok(false),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

async fn put_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<PutFileRequest>,
) -> Response {
    if let Err(resp) = check_session_header(&headers, &state.session_id, true) {
        return resp;
    }

    let mut guard = state.last_version.clone().write_owned().await;
    let writer = state.clone();
    let bytes = req.content.len();
    // Keep saves serialized even if the HTTP request is cancelled during blocking I/O.
    let result = tokio::task::spawn_blocking(move || {
        let next = version(&req.content);
        if !replace_file(&writer.file_path, &req)? {
            return Ok(None);
        }
        *guard = next.clone();
        if req.base_version != next {
            writer.saved_changes.store(true, Ordering::Relaxed);
            let _ = writer.events_tx.send(WsEvent::FileChanged {
                version: next.clone(),
            });
        }
        Ok(Some(next))
    })
    .await
    .map_err(std::io::Error::other)
    .and_then(|result| result);
    let version = match result {
        Ok(Some(version)) => version,
        Ok(None) => {
            warn!(path = %state.file_path.display(), "save conflict");
            return json_error(StatusCode::CONFLICT, "file changed or deleted");
        }
        Err(err) => {
            state.saved_changes.store(false, Ordering::Relaxed);
            error!(
                "Could not save {}: {err}. Copy your changes from the editor before closing it.",
                state.file_path.display()
            );
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
        }
    };

    // If the parent directory did not exist at startup, start watching now.
    {
        let mut guard = state.watcher.lock().expect("watcher mutex poisoned");
        if guard.is_none() {
            match crate::watcher::spawn_watcher(
                state.file_path.clone(),
                state.last_version.clone(),
                state.events_tx.clone(),
            ) {
                Ok(w) => *guard = Some(w),
                Err(err) => warn!(error = %err, "failed to start deferred file watcher"),
            }
        }
    }

    let mtime_ms = tokio::fs::metadata(&state.file_path)
        .await
        .and_then(|m| m.modified())
        .map(system_time_to_ms)
        .unwrap_or(0);

    info!(
        path = %state.file_path.display(),
        bytes,
        mtime_ms,
        "saved file"
    );

    Json(PutFileResponse {
        version,
        ok: true,
        mtime_ms,
        bytes,
    })
    .into_response()
}

fn extension_from_content_type(headers: &HeaderMap) -> &'static str {
    let Some(raw) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    else {
        return "png";
    };
    let mime = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/svg+xml" => "svg",
        "image/bmp" => "bmp",
        "image/avif" => "avif",
        "image/x-icon" | "image/vnd.microsoft.icon" => "ico",
        "image/tiff" => "tiff",
        _ => "png",
    }
}

fn sanitize_upload_filename(
    raw: Option<&str>,
    content_type_ext: &str,
    now_ms: u64,
) -> (String, String) {
    if let Some(input) = raw {
        let no_ctrl: String = input.chars().filter(|c| !c.is_control()).collect();
        let mut base = no_ctrl
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        while base.contains("..") {
            base = base.replace("..", "");
        }
        let base = base.trim();
        if !base.is_empty() && base != "." {
            if let Some((stem, ext)) = base.rsplit_once('.') {
                let ext = ext.trim();
                if !stem.trim().is_empty() && !ext.is_empty() {
                    return (stem.to_string(), ext.to_string());
                }
            }
        }
    }
    (format!("image-{now_ms}"), content_type_ext.to_string())
}

async fn upload_asset(
    State(state): State<AppState>,
    Query(query): Query<UploadQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = check_session_header(&headers, &state.session_id, true) {
        return resp;
    }

    let rel_dir = match crate::config::normalize_assets_dir(&state.assets_dir) {
        Ok(dir) => dir,
        Err(err) => {
            warn!(assets_dir = %state.assets_dir, error = %err, "blocked invalid assets_dir on upload");
            return json_error(StatusCode::FORBIDDEN, err);
        }
    };

    let target_dir = if rel_dir.is_empty() {
        state.base_dir.clone()
    } else {
        state.base_dir.join(&rel_dir)
    };

    if let Err(err) = tokio::fs::create_dir_all(&target_dir).await {
        error!(dir = %target_dir.display(), error = %err, "failed to create assets directory");
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
    }

    let canonical_base = match tokio::fs::canonicalize(&state.base_dir).await {
        Ok(p) => p,
        Err(err) => {
            error!(dir = %state.base_dir.display(), error = %err, "failed to canonicalize base dir");
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
        }
    };
    let canonical_target = match tokio::fs::canonicalize(&target_dir).await {
        Ok(p) => p,
        Err(err) => {
            error!(dir = %target_dir.display(), error = %err, "failed to canonicalize target dir");
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
        }
    };
    if !canonical_target.starts_with(&canonical_base) {
        warn!(
            target = %canonical_target.display(),
            base = %canonical_base.display(),
            "blocked symlink upload traversal"
        );
        return json_error(StatusCode::FORBIDDEN, "path traversal denied");
    }

    let fallback_ext = extension_from_content_type(&headers);
    let now_ms = system_time_to_ms(SystemTime::now());
    let (stem, ext) = sanitize_upload_filename(query.filename.as_deref(), fallback_ext, now_ms);

    let mut suffix: usize = 0;
    let final_name = loop {
        let candidate_name = if suffix == 0 {
            format!("{stem}.{ext}")
        } else {
            format!("{stem}-{suffix}.{ext}")
        };
        let candidate_path = canonical_target.join(&candidate_name);
        match tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate_path)
            .await
        {
            Ok(mut file) => {
                if let Err(err) = file.write_all(&body).await {
                    let _ = tokio::fs::remove_file(&candidate_path).await;
                    error!(path = %candidate_path.display(), error = %err, "failed to write uploaded asset");
                    return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
                }
                if let Err(err) = file.flush().await {
                    error!(path = %candidate_path.display(), error = %err, "failed to flush uploaded asset");
                    return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
                }
                break candidate_name;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                suffix += 1;
            }
            Err(err) => {
                error!(path = %candidate_path.display(), error = %err, "failed to create uploaded asset");
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
            }
        }
    };

    let url = if rel_dir.is_empty() {
        final_name.clone()
    } else {
        format!("{rel_dir}/{final_name}")
    };
    let bytes = body.len();

    info!(url = %url, bytes, "uploaded asset");
    Json(UploadResponse {
        url,
        filename: final_name,
        bytes,
    })
    .into_response()
}

fn is_rel_path_within_base(rel: &Path) -> bool {
    if rel.is_absolute() {
        return false;
    }
    let mut depth: isize = 0;
    for comp in rel.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(_) => depth += 1,
            Component::ParentDir => {
                depth -= 1;
                if depth < 0 {
                    return false;
                }
            }
            Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    depth > 0
}

fn parse_byte_range(header_val: &str, file_len: u64) -> Option<(u64, u64)> {
    if file_len == 0 {
        return None;
    }
    let spec = header_val.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;

    if start_str.is_empty() {
        let suffix_len: u64 = end_str.parse().ok()?;
        if suffix_len == 0 {
            return None;
        }
        let start = file_len.saturating_sub(suffix_len);
        Some((start, file_len - 1))
    } else {
        let start: u64 = start_str.parse().ok()?;
        if start >= file_len {
            return None;
        }
        let end = if end_str.is_empty() {
            file_len - 1
        } else {
            end_str.parse::<u64>().ok()?.min(file_len - 1)
        };
        if end < start {
            return None;
        }
        Some((start, end))
    }
}

async fn get_asset(
    State(state): State<AppState>,
    Query(query): Query<AssetQuery>,
    headers: HeaderMap,
    AxumPath(rel_path): AxumPath<String>,
) -> Response {
    let cache_control = match query.s.as_deref() {
        Some(s) if s == state.session_id => "private, max-age=3600",
        Some(_) => return json_error(StatusCode::GONE, "session mismatch"),
        None => "no-store",
    };

    if rel_path.is_empty() || rel_path.contains('\0') {
        return (StatusCode::BAD_REQUEST, "invalid asset path").into_response();
    }

    let rel = Path::new(&rel_path);
    if !is_rel_path_within_base(rel) {
        warn!(requested = %rel_path, "blocked asset path traversal");
        return (StatusCode::FORBIDDEN, "path traversal denied").into_response();
    }

    let base = match tokio::fs::canonicalize(&state.base_dir).await {
        Ok(p) => p,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return (StatusCode::NOT_FOUND, "asset not found").into_response();
        }
        Err(err) => {
            warn!(dir = %state.base_dir.display(), error = %err, "failed to canonicalize base dir");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "failed to resolve base dir",
            )
                .into_response();
        }
    };

    let candidate = base.join(rel);
    let canonical = match tokio::fs::canonicalize(&candidate).await {
        Ok(p) => p,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return (StatusCode::NOT_FOUND, "asset not found").into_response();
        }
        Err(err) => {
            warn!(requested = %rel_path, error = %err, "failed to canonicalize asset path");
            return (StatusCode::FORBIDDEN, "invalid asset path").into_response();
        }
    };

    if !canonical.starts_with(&base) {
        warn!(
            requested = %rel_path,
            resolved = %canonical.display(),
            base = %base.display(),
            "blocked symlink asset traversal"
        );
        return (StatusCode::FORBIDDEN, "path traversal denied").into_response();
    }

    let file_len = match tokio::fs::metadata(&canonical).await {
        Ok(meta) if meta.is_file() => meta.len(),
        Ok(_) => return (StatusCode::NOT_FOUND, "asset not found").into_response(),
        Err(_) => return (StatusCode::NOT_FOUND, "asset not found").into_response(),
    };

    let mime = mime_guess::from_path(&canonical).first_or_octet_stream();

    if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        let Some((start, end)) = parse_byte_range(range_val, file_len) else {
            return (
                StatusCode::RANGE_NOT_SATISFIABLE,
                [
                    (header::CONTENT_RANGE, format!("bytes */{file_len}")),
                    (header::ACCEPT_RANGES, "bytes".to_string()),
                ],
            )
                .into_response();
        };

        let chunk_len = (end - start + 1) as usize;
        let mut file = match tokio::fs::File::open(&canonical).await {
            Ok(f) => f,
            Err(err) => {
                warn!(path = %canonical.display(), error = %err, "failed to open asset");
                return (StatusCode::INTERNAL_SERVER_ERROR, "failed to read asset").into_response();
            }
        };
        if let Err(err) = file.seek(std::io::SeekFrom::Start(start)).await {
            warn!(path = %canonical.display(), error = %err, "failed to seek asset");
            return (StatusCode::INTERNAL_SERVER_ERROR, "failed to read asset").into_response();
        }
        let mut buf = Vec::with_capacity(chunk_len);
        if let Err(err) = file.take(chunk_len as u64).read_to_end(&mut buf).await {
            warn!(path = %canonical.display(), error = %err, "failed to read asset range");
            return (StatusCode::INTERNAL_SERVER_ERROR, "failed to read asset").into_response();
        }

        return (
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, mime.as_ref().to_string()),
                (header::CACHE_CONTROL, cache_control.to_string()),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{end}/{file_len}"),
                ),
                (header::CONTENT_LENGTH, buf.len().to_string()),
            ],
            buf,
        )
            .into_response();
    }

    let bytes = match tokio::fs::read(&canonical).await {
        Ok(b) => b,
        Err(err) => {
            warn!(path = %canonical.display(), error = %err, "failed to read asset");
            return (StatusCode::INTERNAL_SERVER_ERROR, "failed to read asset").into_response();
        }
    };

    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime.as_ref().to_string()),
            (header::CACHE_CONTROL, cache_control.to_string()),
            (header::ACCEPT_RANGES, "bytes".to_string()),
        ],
        bytes,
    )
        .into_response()
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(query): Query<WsQuery>,
    State(state): State<AppState>,
) -> Response {
    let mismatched = query
        .session
        .as_deref()
        .is_some_and(|s| s != state.session_id);
    if mismatched {
        return ws.on_upgrade(|mut socket| async move {
            let _ = socket
                .send(Message::Text(r#"{"type":"session_mismatch"}"#.into()))
                .await;
            let _ = socket
                .send(Message::Close(Some(CloseFrame {
                    code: WS_CLOSE_SESSION_MISMATCH,
                    reason: "session-mismatch".into(),
                })))
                .await;
        });
    }
    ws.on_upgrade(move |socket| handle_ws(socket, state))
}

fn disconnect_grace_ms(base_grace_ms: u64, graceful_pagehide: bool) -> u64 {
    if base_grace_ms == 0 {
        0
    } else if graceful_pagehide {
        base_grace_ms
    } else {
        base_grace_ms.max(UNEXPECTED_DISCONNECT_GRACE_MS)
    }
}

async fn handle_ws(mut socket: WebSocket, state: AppState) {
    let mut rx = state.events_tx.subscribe();
    let count = state.active_ws_clients.fetch_add(1, Ordering::SeqCst) + 1;
    debug!(active_clients = count, "websocket client connected");

    // Subscribe first so changes during the client's initial refresh are queued.
    let _ = socket
        .send(Message::Text(r#"{"type":"file_changed"}"#.into()))
        .await;
    let mut clean_close = false;
    let mut graceful_pagehide = false;
    loop {
        tokio::select! {
            _ = state.shutdown_notify.notified() => {
                let _ = socket.send(Message::Text(r#"{"type":"shutdown"}"#.into())).await;
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
            event = rx.recv() => {
                match event {
                    Ok(ev) => {
                        let Ok(payload) = serde_json::to_string(&ev) else {
                            continue;
                        };
                        if socket.send(Message::Text(payload.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        warn!(skipped, "websocket receiver lagged");
                        let _ = socket.send(Message::Text(r#"{"type":"file_changed"}"#.into())).await;
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Close(Some(frame)))) => {
                        clean_close = frame.reason == "pagehide-saved";
                        graceful_pagehide = frame.reason == "pagehide-saved" || frame.reason == "pagehide-dirty";
                        break;
                    }
                    Some(Ok(Message::Close(None))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }

    if !clean_close {
        state.unconfirmed_close.store(true, Ordering::SeqCst);
    }
    let remaining = state.active_ws_clients.fetch_sub(1, Ordering::SeqCst) - 1;
    debug!(active_clients = remaining, "websocket client disconnected");

    // Auto-exit after a grace period when the last browser tab closes.
    // Normal pagehide (tab close / reload) uses the short grace period, while
    // unexpected drops get a longer window so the browser can reconnect.
    if remaining == 0 && state.auto_exit_on_close {
        let clients = state.active_ws_clients.clone();
        let shutdown = state.shutdown_notify.clone();
        let grace_ms = disconnect_grace_ms(state.close_grace_ms, graceful_pagehide);
        tokio::spawn(async move {
            if grace_ms > 0 {
                tokio::time::sleep(Duration::from_millis(grace_ms)).await;
            }
            if clients.load(Ordering::SeqCst) == 0 {
                debug!(
                    grace_ms,
                    graceful_pagehide, "all browser tabs closed; triggering graceful shutdown"
                );
                shutdown.notify_waiters();
            }
        });
    }
}

async fn serve_index(headers: HeaderMap) -> Response {
    serve_embedded("index.html", &headers)
}

async fn serve_static(headers: HeaderMap, AxumPath(path): AxumPath<String>) -> Response {
    let trimmed = path.trim_start_matches('/');
    let target = if trimmed.is_empty() {
        "index.html"
    } else {
        trimmed
    };
    serve_embedded(target, &headers)
}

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

fn serve_embedded(path: &str, headers: &HeaderMap) -> Response {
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::net::{TcpListener, TcpStream};

    async fn spawn_test_server(file_path: PathBuf) -> (std::net::SocketAddr, AppState) {
        spawn_test_server_with_config(file_path, String::new(), None).await
    }

    async fn spawn_test_server_with_config(
        file_path: PathBuf,
        assets_dir: String,
        font_family: Option<String>,
    ) -> (std::net::SocketAddr, AppState) {
        let base_dir = file_path.parent().unwrap().to_path_buf();
        let filename = file_path.file_name().unwrap().to_string_lossy().to_string();
        let (events_tx, _) = broadcast::channel(16);
        let state = AppState {
            session_id: "test-session".to_string(),
            file_path,
            base_dir,
            filename,
            saved_changes: Arc::new(AtomicBool::new(false)),
            unconfirmed_close: Arc::new(AtomicBool::new(false)),
            last_version: Arc::new(RwLock::new(String::new())),
            events_tx,
            watcher: Arc::new(Mutex::new(None)),
            active_ws_clients: Arc::new(AtomicUsize::new(0)),
            shutdown_notify: Arc::new(Notify::new()),
            auto_exit_on_close: false,
            close_grace_ms: 500,
            assets_dir,
            font_family,
            font_size: None,
            line_height: None,
            content_width: None,
            text_align: None,
            theme: None,
            custom_css: None,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = router(state.clone());
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (addr, state)
    }

    async fn http_raw(addr: std::net::SocketAddr, raw_req: &[u8]) -> (u16, String, Vec<u8>) {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(raw_req).await.unwrap();

        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        let split = buf
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("valid HTTP response");
        let headers_str = String::from_utf8_lossy(&buf[..split]).to_string();
        let status = headers_str
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse::<u16>()
            .unwrap();
        let resp_body = buf[split + 4..].to_vec();
        (status, headers_str, resp_body)
    }

    async fn http_request(
        addr: std::net::SocketAddr,
        method: &str,
        target: &str,
        body: Option<&str>,
    ) -> (u16, String, Vec<u8>) {
        let req = match body {
            Some(b) => format!(
                "{method} {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Mde-Session: test-session\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}",
                b.len()
            ),
            None => format!(
                "{method} {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
            ),
        };
        http_raw(addr, req.as_bytes()).await
    }

    async fn http_upload(
        addr: std::net::SocketAddr,
        target: &str,
        content_type: Option<&str>,
        body: &[u8],
    ) -> (u16, String, Vec<u8>) {
        let ct_header = content_type
            .map(|ct| format!("Content-Type: {ct}\r\n"))
            .unwrap_or_default();
        let head = format!(
            "POST {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Mde-Session: test-session\r\n{ct_header}Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let mut req = head.into_bytes();
        req.extend_from_slice(body);
        http_raw(addr, &req).await
    }

    #[tokio::test]
    async fn api_get_and_put_creates_missing_file_and_updates_last_saved() {
        let tmp = tempfile::tempdir().unwrap();
        let target_file = tmp.path().join("nested/note.md");
        let (addr, state) = spawn_test_server(target_file.clone()).await;

        let (status, _, body) = http_request(addr, "GET", "/api/file", None).await;
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["filename"], "note.md");
        assert_eq!(parsed["content"], "");
        assert_eq!(parsed["mtime_ms"], 0);
        assert_eq!(parsed["version"], "missing");

        let payload =
            serde_json::json!({ "base_version": "missing", "content": "# Hello\n\nWorld" })
                .to_string();
        let (status, _, body) = http_request(addr, "PUT", "/api/file", Some(&payload)).await;
        assert_eq!(status, 200);
        let put_res: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(put_res["ok"], true);
        assert_eq!(put_res["bytes"], 14);
        assert!(put_res["mtime_ms"].as_u64().unwrap() > 0);
        assert_eq!(
            std::fs::read_to_string(&target_file).unwrap(),
            "# Hello\n\nWorld"
        );
        assert_eq!(
            *state.last_version.read().await,
            version("# Hello\n\nWorld")
        );

        let (status, _, body) = http_request(addr, "GET", "/api/file", None).await;
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["content"], "# Hello\n\nWorld");
    }

    async fn save(addr: std::net::SocketAddr, base: &str, content: &str) -> u16 {
        let payload = serde_json::json!({"base_version": base, "content": content}).to_string();
        http_request(addr, "PUT", "/api/file", Some(&payload))
            .await
            .0
    }

    #[tokio::test]
    async fn large_markdown_round_trip() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("large.md");
        let (addr, _) = spawn_test_server(path.clone()).await;
        let content = "# abc\n".repeat(400_000);
        assert_eq!(save(addr, "missing", &content).await, 200);
        let (_, _, body) = http_request(addr, "GET", "/api/file", None).await;
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["version"], version(&content));
        assert_eq!(json["content"], content);
    }

    #[tokio::test]
    async fn stale_saves_preserve_external_edits_and_deletions() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("note.md");
        let (addr, state) = spawn_test_server(path.clone()).await;
        assert_eq!(save(addr, "missing", "").await, 200);
        let mut events = state.events_tx.subscribe();
        std::fs::write(&path, "external").unwrap();
        assert_eq!(save(addr, &version(""), "stale").await, 409);
        assert_eq!(save(addr, "missing", "stale").await, 409);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "external");
        std::fs::remove_file(&path).unwrap();
        assert_eq!(save(addr, &version("external"), "stale").await, 409);
        assert!(!path.exists());
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 0);
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if matches!(events.recv().await.unwrap(), WsEvent::FileChanged { version } if version == "missing") {
                    break;
                }
            }
        }).await.unwrap();
        assert_eq!(save(addr, "missing", "restored").await, 200);
    }

    #[tokio::test]
    async fn concurrent_saves_from_one_version_only_commit_once() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("note.md");
        std::fs::write(&path, "base").unwrap();
        let (addr, _) = spawn_test_server(path.clone()).await;
        let base = version("base");
        let statuses = tokio::join!(save(addr, &base, "left"), save(addr, &base, "right"));
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(matches!(
            (statuses, content.as_str()),
            ((200, 409), "left") | ((409, 200), "right")
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn atomic_save_keeps_symlink_and_permissions() {
        use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("note.md");
        let link = tmp.path().join("link.md");
        std::fs::write(&path, "old").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
        symlink("note.md", &link).unwrap();
        let before = path.metadata().unwrap();
        let (addr, _) = spawn_test_server(link.clone()).await;
        assert_eq!(save(addr, &version("old"), "new").await, 200);
        assert!(link.is_symlink());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
        assert_ne!(before.ino(), path.metadata().unwrap().ino());
        assert_eq!(before.mode(), path.metadata().unwrap().mode());
    }

    #[tokio::test]
    async fn assets_serves_relative_files_and_blocks_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let docs_dir = tmp.path().join("docs");
        let img_dir = docs_dir.join("images");
        std::fs::create_dir_all(&img_dir).unwrap();
        std::fs::write(img_dir.join("pic.svg"), "<svg></svg>").unwrap();

        let outside_file = tmp.path().join("secret.txt");
        std::fs::write(&outside_file, "top-secret").unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside_file, docs_dir.join("escape.txt")).unwrap();

        let md_file = docs_dir.join("README.md");
        let (addr, _) = spawn_test_server(md_file).await;

        let (status, headers, body) =
            http_request(addr, "GET", "/api/assets/images/pic.svg", None).await;
        assert_eq!(status, 200);
        let lower_headers = headers.to_ascii_lowercase();
        assert!(lower_headers.contains("image/svg+xml"));
        assert!(lower_headers.contains("cache-control: no-store"));
        assert_eq!(body, b"<svg></svg>");

        let (status, headers, body) = http_request(
            addr,
            "GET",
            "/api/assets/images/pic.svg?s=test-session",
            None,
        )
        .await;
        assert_eq!(status, 200);
        assert!(headers
            .to_ascii_lowercase()
            .contains("cache-control: private, max-age=3600"));
        assert_eq!(body, b"<svg></svg>");

        let (status, _, _) = http_request(
            addr,
            "GET",
            "/api/assets/images/pic.svg?s=old-session",
            None,
        )
        .await;
        assert_eq!(status, 410);

        let (status, _, _) = http_request(addr, "GET", "/api/assets/../secret.txt", None).await;
        assert_eq!(status, 403);

        let (status, _, _) = http_request(addr, "GET", "/api/assets/%2e%2e/secret.txt", None).await;
        assert_eq!(status, 403);

        #[cfg(unix)]
        {
            let (status, _, _) = http_request(addr, "GET", "/api/assets/escape.txt", None).await;
            assert_eq!(status, 403);
        }
    }

    #[tokio::test]
    async fn api_get_file_includes_config_font_family() {
        let tmp = tempfile::tempdir().unwrap();
        let target_file = tmp.path().join("note.md");
        let (addr, _) = spawn_test_server_with_config(
            target_file,
            String::new(),
            Some("LXGW WenKai, sans-serif".to_string()),
        )
        .await;

        let (status, _, body) = http_request(addr, "GET", "/api/file", None).await;
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["config"]["font_family"], "LXGW WenKai, sans-serif");
    }

    #[tokio::test]
    async fn upload_same_dir_dedup_and_preserves_spaces() {
        let tmp = tempfile::tempdir().unwrap();
        let docs_dir = tmp.path().join("docs");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let md_file = docs_dir.join("README.md");
        let (addr, _) = spawn_test_server(md_file).await;

        let payload = b"\x89PNG\r\n\x1a\nfake-png";
        let (status, _, body) = http_upload(
            addr,
            "/api/upload?filename=my%20shot.png",
            Some("image/png"),
            payload,
        )
        .await;
        assert_eq!(status, 200);
        let res1: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(res1["filename"], "my shot.png");
        assert_eq!(res1["url"], "my shot.png");
        assert_eq!(res1["bytes"], payload.len());
        assert_eq!(
            std::fs::read(docs_dir.join("my shot.png")).unwrap(),
            payload
        );

        // Second & third uploads deduplicate as stem-1.ext, stem-2.ext
        let (status, _, body) = http_upload(
            addr,
            "/api/upload?filename=my%20shot.png",
            Some("image/png"),
            b"second",
        )
        .await;
        assert_eq!(status, 200);
        let res2: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(res2["filename"], "my shot-1.png");
        assert_eq!(res2["url"], "my shot-1.png");

        let (status, _, body) = http_upload(
            addr,
            "/api/upload?filename=my%20shot.png",
            Some("image/png"),
            b"third",
        )
        .await;
        assert_eq!(status, 200);
        let res3: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(res3["filename"], "my shot-2.png");
        assert_eq!(res3["url"], "my shot-2.png");
        assert_eq!(
            std::fs::read(docs_dir.join("my shot-2.png")).unwrap(),
            b"third"
        );
    }

    #[tokio::test]
    async fn upload_into_subdir_creates_dir_and_serves_via_assets() {
        let tmp = tempfile::tempdir().unwrap();
        let docs_dir = tmp.path().join("docs");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let md_file = docs_dir.join("note.md");
        let (addr, _) =
            spawn_test_server_with_config(md_file, "assets/images".to_string(), None).await;

        let (status, _, body) = http_upload(
            addr,
            "/api/upload?filename=diagram.webp",
            Some("image/webp"),
            b"webp-bytes",
        )
        .await;
        assert_eq!(status, 200);
        let res: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(res["filename"], "diagram.webp");
        assert_eq!(res["url"], "assets/images/diagram.webp");
        assert_eq!(res["bytes"], 10);
        assert_eq!(
            std::fs::read(docs_dir.join("assets/images/diagram.webp")).unwrap(),
            b"webp-bytes"
        );

        let (get_status, _, get_body) =
            http_request(addr, "GET", "/api/assets/assets/images/diagram.webp", None).await;
        assert_eq!(get_status, 200);
        assert_eq!(get_body, b"webp-bytes");
    }

    #[tokio::test]
    async fn upload_sanitizes_filenames_and_falls_back_by_content_type() {
        let tmp = tempfile::tempdir().unwrap();
        let docs_dir = tmp.path().join("docs");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let (addr, _) = spawn_test_server(docs_dir.join("note.md")).await;

        // Path traversal & Windows separators stripped to basename
        let (status, _, body) = http_upload(
            addr,
            "/api/upload?filename=../../etc/passwd.png",
            Some("image/png"),
            b"a",
        )
        .await;
        assert_eq!(status, 200);
        let res: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(res["filename"], "passwd.png");

        let (status, _, body) = http_upload(
            addr,
            "/api/upload?filename=C:%5CUsers%5Civan%5Cpic.jpg",
            Some("image/jpeg"),
            b"b",
        )
        .await;
        assert_eq!(status, 200);
        let res: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(res["filename"], "pic.jpg");

        // Control chars and `..` removed
        let (status, _, body) = http_upload(
            addr,
            "/api/upload?filename=bad%00..name%0A.gif",
            Some("image/gif"),
            b"c",
        )
        .await;
        assert_eq!(status, 200);
        let res: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(res["filename"], "badname.gif");

        // Missing filename -> timestamp + Content-Type extension
        let (status, _, body) = http_upload(
            addr,
            "/api/upload",
            Some("image/jpeg; charset=binary"),
            b"d",
        )
        .await;
        assert_eq!(status, 200);
        let res: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let fname = res["filename"].as_str().unwrap();
        assert!(
            fname.starts_with("image-") && fname.ends_with(".jpg"),
            "{fname}"
        );

        // No extension -> timestamp + fallback png
        let (status, _, body) =
            http_upload(addr, "/api/upload?filename=screenshot", None, b"e").await;
        assert_eq!(status, 200);
        let res: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let fname = res["filename"].as_str().unwrap();
        assert!(
            fname.starts_with("image-") && fname.ends_with(".png"),
            "{fname}"
        );
    }

    #[tokio::test]
    async fn upload_blocks_unsafe_assets_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let docs_dir = tmp.path().join("docs");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let (addr, _) =
            spawn_test_server_with_config(docs_dir.join("note.md"), "../escape".to_string(), None)
                .await;

        let (status, _, _) = http_upload(
            addr,
            "/api/upload?filename=pic.png",
            Some("image/png"),
            b"x",
        )
        .await;
        assert_eq!(status, 403);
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

    #[tokio::test]
    async fn embedded_static_serves_gzip_and_cache_headers() {
        let tmp = tempfile::tempdir().unwrap();
        let (addr, _) = spawn_test_server(tmp.path().join("note.md")).await;

        // Plain request without Accept-Encoding gets decoded HTML + no-cache
        let (status, headers, plain_body) = http_request(addr, "GET", "/", None).await;
        assert_eq!(status, 200);
        let lower_headers = headers.to_ascii_lowercase();
        assert!(lower_headers.contains("cache-control: no-cache"));
        assert!(!lower_headers.contains("content-encoding: gzip"));
        assert!(String::from_utf8_lossy(&plain_body).contains("<!doctype html>"));

        // Request with Accept-Encoding: gzip gets gzipped bytes that decode identically
        let req = "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: gzip, br\r\nConnection: close\r\n\r\n";
        let (status, gz_headers, gz_body) = http_raw(addr, req.as_bytes()).await;
        assert_eq!(status, 200);
        let lower_gz = gz_headers.to_ascii_lowercase();
        assert!(lower_gz.contains("content-encoding: gzip"));
        assert!(lower_gz.contains("vary: accept-encoding"));
        assert!(lower_gz.contains("cache-control: no-cache"));

        let mut decoded = Vec::new();
        std::io::Read::read_to_end(&mut GzDecoder::new(gz_body.as_slice()), &mut decoded).unwrap();
        assert_eq!(decoded, plain_body);

        // Hashed asset under /assets/ gets immutable long-term cache header
        let html = String::from_utf8_lossy(&plain_body);
        let start = html
            .find("/assets/")
            .expect("index.html must reference /assets/");
        let rest = &html[start..];
        let end = rest.find('"').expect("asset url closing quote");
        let asset_url = &rest[..end];
        let asset_req = format!(
            "GET {asset_url} HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: gzip\r\nConnection: close\r\n\r\n"
        );
        let (status, asset_headers, _) = http_raw(addr, asset_req.as_bytes()).await;
        assert_eq!(status, 200);
        let lower_asset = asset_headers.to_ascii_lowercase();
        assert!(lower_asset.contains("cache-control: public, max-age=31536000, immutable"));
        assert!(lower_asset.contains("content-encoding: gzip"));
    }

    #[test]
    fn disconnect_grace_distinguishes_pagehide_from_unexpected_drop() {
        assert_eq!(disconnect_grace_ms(500, true), 500);
        assert_eq!(
            disconnect_grace_ms(500, false),
            UNEXPECTED_DISCONNECT_GRACE_MS
        );
        assert_eq!(disconnect_grace_ms(20_000, false), 20_000);
        assert_eq!(disconnect_grace_ms(0, true), 0);
        assert_eq!(disconnect_grace_ms(0, false), 0);
    }

    #[tokio::test]
    async fn session_id_prevents_cross_instance_writes_and_reads() {
        let tmp = tempfile::tempdir().unwrap();
        let file_b = tmp.path().join("b.md");
        let (addr, _) = spawn_test_server(file_b.clone()).await;

        let (status, _, body) = http_request(addr, "GET", "/api/file", None).await;
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["session_id"], "test-session");

        // Stale session header on GET /api/file returns 410 Gone
        let stale_get = "GET /api/file HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Mde-Session: old-session\r\nConnection: close\r\n\r\n";
        let (status, _, _) = http_raw(addr, stale_get.as_bytes()).await;
        assert_eq!(status, 410);

        // Stale or missing session header on PUT /api/file returns 410 Gone without writing file_b
        let payload =
            serde_json::json!({ "base_version": "missing", "content": "from a.md" }).to_string();
        let stale_put = format!(
            "PUT /api/file HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Mde-Session: old-session\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
            payload.len()
        );
        let (status, _, _) = http_raw(addr, stale_put.as_bytes()).await;
        assert_eq!(status, 410);
        assert!(!file_b.exists());

        let missing_put = format!(
            "PUT /api/file HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
            payload.len()
        );
        let (status, _, _) = http_raw(addr, missing_put.as_bytes()).await;
        assert_eq!(status, 410);
        assert!(!file_b.exists());

        // Stale session header on POST /api/upload returns 410 Gone
        let stale_upload = "POST /api/upload?filename=a.png HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Mde-Session: old-session\r\nContent-Type: image/png\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx";
        let (status, _, _) = http_raw(addr, stale_upload.as_bytes()).await;
        assert_eq!(status, 410);
    }
}
