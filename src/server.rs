use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use flate2::read::GzDecoder;
use include_dir::{include_dir, Dir};
use notify::RecommendedWatcher;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{broadcast, watch, Notify, RwLock};
use tracing::{debug, error, info, warn};

const MAX_BODY_BYTES: usize = 100 * 1024 * 1024;
const UNEXPECTED_DISCONNECT_GRACE_MS: u64 = 15_000;
const RELOAD_GRACE_MS: u64 = 3_000;
const PENDING_NAV_TTL: Duration = Duration::from_secs(5);
const WS_PING_INTERVAL: Duration = Duration::from_secs(2);
const MIN_PAGEHIDE_GRACE_MS: u64 = 150;
const RTT_GRACE_MULTIPLIER: f64 = 6.0;
const JITTER_GRACE_MULTIPLIER: f64 = 4.0;
pub const SHUTDOWN_ACK_TIMEOUT_MS: u64 = 3_000;
pub const SHUTDOWN_WAIT_EXTRA_MS: u64 = 500;
const SHUTDOWN_MESSAGE: &str = r#"{"type":"shutdown"}"#;

static WEB_DIST: Dir<'_> = include_dir!("$OUT_DIR/web_dist_embedded");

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
    pub access_key: String,
    pub uploads: Arc<Mutex<std::collections::HashSet<PathBuf>>>,
    pub asset_key: String,
    pub file_path: PathBuf,
    pub base_dir: PathBuf,
    pub filename: String,
    pub saved_changes: Arc<AtomicBool>,
    pub unconfirmed_close: Arc<AtomicBool>,
    pub last_version: Arc<RwLock<String>>,
    pub events_tx: broadcast::Sender<WsEvent>,
    pub watcher: Arc<Mutex<Option<RecommendedWatcher>>>,
    pub active_ws_clients: Arc<AtomicUsize>,
    pub clients_changed: Arc<Notify>,
    pub first_connection: Arc<Notify>,
    pub shutdown_tx: watch::Sender<bool>,
    pub exit_generation: Arc<AtomicU64>,
    pub exit_pending: Arc<AtomicBool>,
    pub auto_exit_triggered: Arc<AtomicBool>,
    pub exit_reason: Arc<Mutex<Option<&'static str>>>,
    pub pending_nav_at: Arc<Mutex<Option<Instant>>>,
    pub auto_save: crate::config::AutoSaveMode,
    pub json_events: bool,
    pub close_grace_ms: Option<u64>,
    pub sharing: bool,
    pub assets_dir: String,
    pub font_family: Option<String>,
    pub font_size: Option<u16>,
    pub line_height: Option<f32>,
    pub content_width: Option<u16>,
    pub text_align: Option<String>,
    pub custom_css: Option<PathBuf>,
}

#[derive(Clone, Debug, Serialize)]
pub struct FileConfigResponse {
    pub auto_save: crate::config::AutoSaveMode,
    pub font_family: Option<String>,
    pub font_size: Option<u16>,
    pub line_height: Option<f32>,
    pub content_width: Option<u16>,
    pub text_align: Option<String>,
    pub has_custom_css: bool,
}

#[derive(Serialize)]
struct GetFileResponse {
    asset_key: String,
    version: String,
    path: String,
    filename: String,
    content: String,
    mtime_ms: u64,
    config: FileConfigResponse,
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
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    patch: Option<PatchRequest>,
    #[serde(default)]
    target_hash: Option<String>,
    #[serde(default)]
    manual: Option<bool>,
}

#[derive(Deserialize)]
struct PatchRequest {
    start: usize,
    delete: usize,
    insert: String,
}

#[derive(Deserialize, Default)]
struct PostExitRequest {
    reason: Option<String>,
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
                // Probe the key after a failed WebSocket handshake without reading the file.
                .head(|| async { StatusCode::OK })
                .put(put_file)
                .layer(DefaultBodyLimit::max(MAX_BODY_BYTES)),
        )
        .route(
            "/api/upload",
            post(upload_asset).layer(DefaultBodyLimit::max(MAX_BODY_BYTES)),
        )
        .route("/api/cursor", post(post_cursor))
        .route("/api/exit", post(post_exit))
        .route("/ws", get(ws_handler))
        .route_layer(axum::middleware::from_fn_with_state(
            state.access_key.clone(),
            crate::access::authorize,
        ))
        .route("/api/assets/{*path}", get(get_asset))
        .route("/api/custom.css", get(get_custom_css))
        .route("/", get(serve_index))
        .route("/{*path}", get(serve_static))
        .layer(axum::middleware::map_response(crate::access::protect))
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

async fn get_file(State(state): State<AppState>) -> Response {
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
        asset_key: state.asset_key,
        version,
        path: state.file_path.display().to_string(),
        filename: state.filename,
        content,
        mtime_ms,
        config: FileConfigResponse {
            auto_save: state.auto_save,
            font_family: state.font_family,
            font_size: state.font_size,
            line_height: state.line_height,
            content_width: state.content_width,
            text_align: state.text_align,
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

async fn post_exit(State(state): State<AppState>, body: Option<Json<PostExitRequest>>) -> Response {
    let reason = match body.as_ref().and_then(|b| b.reason.as_deref()) {
        Some("saved") => "saved",
        _ => "closed",
    };
    if let Ok(mut slot) = state.exit_reason.lock() {
        if slot.is_none() {
            *slot = Some(reason);
        }
    }
    state.auto_exit_triggered.store(false, Ordering::SeqCst);
    state.shutdown_tx.send_replace(true);
    info!(reason, "exit requested by client");
    StatusCode::NO_CONTENT.into_response()
}

fn css_response(css: String) -> Response {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], css).into_response()
}

async fn get_custom_css(
    State(state): State<AppState>,
    Query(query): Query<AssetQuery>,
) -> Response {
    if query.s.as_deref() != Some(&state.asset_key) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(path) = state.custom_css.as_ref() else {
        return css_response(String::new());
    };
    match tokio::fs::read_to_string(path).await {
        Ok(css) => css_response(css),
        Err(err) => {
            warn!(path = %path.display(), error = %err, "failed to read CSS file");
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

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(bytes))
}

enum PutFailure {
    Invalid(&'static str),
    Conflict,
    Io(std::io::Error),
}

impl From<std::io::Error> for PutFailure {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err)
    }
}

fn save_content(path: &Path, req: PutFileRequest) -> Result<(String, usize, bool), PutFailure> {
    use PutFailure::{Conflict, Invalid};
    let base = &req.base_version;
    let content = match (req.content, req.patch, req.target_hash) {
        (Some(content), None, None) => content,
        (None, Some(patch), Some(hash)) => {
            let mut current = match std::fs::read_to_string(path) {
                Ok(text) => text,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Err(Conflict),
                Err(err) => return Err(err.into()),
            };
            let current_version = version(&current);
            if current_version != *base {
                // The previous response may have been lost after the rename.
                if sha256_hex(current.as_bytes()) == hash {
                    return Ok((current_version, current.len(), false));
                }
                return Err(Conflict);
            }
            let end = patch
                .start
                .checked_add(patch.delete)
                .ok_or(Invalid("patch range overflow"))?;
            if current.get(patch.start..end).is_none() {
                return Err(Invalid("invalid UTF-8 patch range"));
            }
            current.replace_range(patch.start..end, &patch.insert);
            if sha256_hex(current.as_bytes()) != hash {
                return Err(Invalid("target hash mismatch"));
            }
            current
        }
        _ => return Err(Invalid("expected content or patch with target_hash")),
    };
    let next = version(&content);
    match replace_file(path, base, &content)? {
        ReplaceResult::Written => Ok((next, content.len(), true)),
        ReplaceResult::Unchanged => Ok((next, content.len(), false)),
        ReplaceResult::Conflict => Err(Conflict),
    }
}

enum ReplaceResult {
    Written,
    Unchanged,
    Conflict,
}

// Prepare the replacement before checking the base so a slow sync cannot hide an external edit.
fn replace_file(path: &Path, base_version: &str, content: &str) -> std::io::Result<ReplaceResult> {
    use std::io::{ErrorKind, Write};
    let target = match std::fs::canonicalize(path) {
        Ok(target) => target,
        Err(err) if err.kind() == ErrorKind::NotFound && !path.is_symlink() => path.to_owned(),
        Err(err) => return Err(err),
    };
    let parent = target.parent().unwrap();
    if base_version == "missing" {
        std::fs::create_dir_all(parent)?;
    } else if !parent.exists() {
        return Ok(ReplaceResult::Conflict);
    }
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(content.as_bytes())?;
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
    if base_version == "missing" {
        return match tmp.persist_noclobber(&target) {
            Ok(_) => Ok(ReplaceResult::Written),
            Err(err) if err.error.kind() == ErrorKind::AlreadyExists => {
                match std::fs::read_to_string(&target) {
                    Ok(current) if current == content => Ok(ReplaceResult::Unchanged),
                    Ok(_) => Ok(ReplaceResult::Conflict),
                    Err(err) if err.kind() == ErrorKind::NotFound => Ok(ReplaceResult::Conflict),
                    Err(err) => Err(err),
                }
            }
            Err(err) => Err(err.error),
        };
    }
    match std::fs::read_to_string(&target) {
        Ok(current) if version(&current) == base_version => {
            tmp.persist(&target)?;
            Ok(ReplaceResult::Written)
        }
        Ok(current) if current == content => Ok(ReplaceResult::Unchanged),
        Ok(_) => Ok(ReplaceResult::Conflict),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(ReplaceResult::Conflict),
        Err(err) => Err(err),
    }
}

async fn put_file(State(state): State<AppState>, Json(req): Json<PutFileRequest>) -> Response {
    let mut guard = state.last_version.clone().write_owned().await;
    let writer = state.clone();
    let manual = req.manual.unwrap_or(true);
    // Keep saves serialized even if the HTTP request is cancelled during blocking I/O.
    let result = tokio::task::spawn_blocking(move || {
        let base = req.base_version.clone();
        let (next, bytes, wrote) = save_content(&writer.file_path, req)?;
        if wrote {
            *guard = next.clone();
            if base != next {
                writer.saved_changes.store(true, Ordering::Relaxed);
                let _ = writer.events_tx.send(WsEvent::FileChanged {
                    version: next.clone(),
                });
            }
        }
        Ok((next, bytes, wrote))
    })
    .await
    .unwrap_or_else(|err| Err(PutFailure::Io(std::io::Error::other(err))));
    let (version, bytes, wrote) = match result {
        Ok(success) => success,
        Err(PutFailure::Invalid(msg)) => {
            warn!(path = %state.file_path.display(), error = %msg, "invalid put request");
            return json_error(StatusCode::UNPROCESSABLE_ENTITY, msg);
        }
        Err(PutFailure::Conflict) => {
            warn!(path = %state.file_path.display(), "save conflict");
            return json_error(StatusCode::CONFLICT, "file changed or deleted");
        }
        Err(PutFailure::Io(err)) => {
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
        manual,
        wrote,
        "saved file"
    );

    if wrote && state.json_events {
        let file = state.file_path.display().to_string();
        crate::emit_json_line(&crate::SavedEvent {
            event: "saved",
            file: &file,
            version: &version,
            bytes,
            mtime_ms,
            manual,
        });
    }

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

fn is_markdown(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|v| v.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "md" | "markdown" | "mkd" | "mkdn" | "mdown" | "mdwn" | "mdtxt" | "mdtext" | "markdn"
    )
}

async fn upload_asset(
    State(state): State<AppState>,
    Query(query): Query<UploadQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_markdown(&state.file_path) {
        return StatusCode::FORBIDDEN.into_response();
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
                state.uploads.lock().unwrap().insert(candidate_path);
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
    if query.s.as_deref() != Some(&state.asset_key) || !is_markdown(&state.file_path) {
        return StatusCode::FORBIDDEN.into_response();
    }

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

    let mime = mime_guess::from_path(&canonical).first_or_octet_stream();
    let media = matches!(mime.type_().as_str(), "image" | "audio" | "video");
    if !media && !state.uploads.lock().unwrap().contains(&canonical) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let file_len = match tokio::fs::metadata(&canonical).await {
        Ok(meta) if meta.is_file() => meta.len(),
        Ok(_) => return (StatusCode::NOT_FOUND, "asset not found").into_response(),
        Err(_) => return (StatusCode::NOT_FOUND, "asset not found").into_response(),
    };

    let mut asset_headers = HeaderMap::new();
    asset_headers.insert(
        header::CONTENT_SECURITY_POLICY,
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"
            .parse()
            .unwrap(),
    );
    if media {
        asset_headers.insert(header::CONTENT_TYPE, mime.as_ref().parse().unwrap());
    } else {
        asset_headers.insert(
            header::CONTENT_TYPE,
            "application/octet-stream".parse().unwrap(),
        );
        asset_headers.insert(header::CONTENT_DISPOSITION, "attachment".parse().unwrap());
    }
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
            asset_headers,
            [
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
        asset_headers,
        [(header::ACCEPT_RANGES, "bytes")],
        bytes,
    )
        .into_response()
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> Response {
    ws.protocols(["wedit"])
        .on_upgrade(move |socket| handle_ws(socket, state))
}

#[derive(Debug, Default, Clone, Copy)]
struct RttStats {
    srtt_ms: Option<f64>,
    jitter_ms: f64,
}

impl RttStats {
    fn record(&mut self, sample: Duration) {
        let sample_ms = sample.as_secs_f64() * 1000.0;
        match self.srtt_ms {
            None => self.srtt_ms = Some(sample_ms),
            Some(previous) => {
                let deviation = (sample_ms - previous).abs();
                self.jitter_ms = self.jitter_ms * 0.75 + deviation * 0.25;
                self.srtt_ms = Some(previous * 0.875 + sample_ms * 0.125);
            }
        }
    }

    fn adaptive_pagehide_grace_ms(&self) -> u64 {
        let Some(srtt_ms) = self.srtt_ms else {
            return crate::config::DEFAULT_CLOSE_GRACE_MS;
        };
        let raw_ms =
            (RTT_GRACE_MULTIPLIER * srtt_ms + JITTER_GRACE_MULTIPLIER * self.jitter_ms).ceil();
        (raw_ms as u64).clamp(MIN_PAGEHIDE_GRACE_MS, UNEXPECTED_DISCONNECT_GRACE_MS)
    }
}

fn disconnect_grace_ms(
    explicit_grace_ms: Option<u64>,
    graceful_pagehide: bool,
    reload_in_flight: bool,
    rtt: &RttStats,
) -> u64 {
    let base = explicit_grace_ms.unwrap_or_else(|| rtt.adaptive_pagehide_grace_ms());
    if explicit_grace_ms == Some(0) {
        0
    } else if !graceful_pagehide {
        base.max(UNEXPECTED_DISCONNECT_GRACE_MS)
    } else if reload_in_flight {
        base.max(RELOAD_GRACE_MS)
    } else {
        base
    }
}

fn is_prefetch_request(headers: &HeaderMap) -> bool {
    for name in ["sec-purpose", "purpose"] {
        if let Some(val) = headers.get(name).and_then(|v| v.to_str().ok()) {
            let lower = val.to_ascii_lowercase();
            if lower.contains("prefetch") || lower.contains("prerender") {
                return true;
            }
        }
    }
    false
}

fn has_fresh_pending_nav(state: &AppState) -> bool {
    let Ok(mut slot) = state.pending_nav_at.lock() else {
        return false;
    };
    match *slot {
        Some(at) if at.elapsed() <= PENDING_NAV_TTL => true,
        Some(_) => {
            *slot = None;
            false
        }
        None => false,
    }
}

fn schedule_auto_exit(
    state: &AppState,
    grace_ms: u64,
    graceful_pagehide: bool,
    reload_in_flight: bool,
) {
    let generation = state.exit_generation.fetch_add(1, Ordering::SeqCst) + 1;
    state.exit_pending.store(true, Ordering::SeqCst);
    let clients = state.active_ws_clients.clone();
    let shutdown_tx = state.shutdown_tx.clone();
    let exit_generation = state.exit_generation.clone();
    let exit_pending = state.exit_pending.clone();
    let auto_exit_triggered = state.auto_exit_triggered.clone();
    tokio::spawn(async move {
        if grace_ms > 0 {
            tokio::time::sleep(Duration::from_millis(grace_ms)).await;
        }
        if clients.load(Ordering::SeqCst) == 0
            && exit_generation.load(Ordering::SeqCst) == generation
        {
            exit_pending.store(false, Ordering::SeqCst);
            auto_exit_triggered.store(true, Ordering::SeqCst);
            debug!(
                grace_ms,
                graceful_pagehide,
                reload_in_flight,
                "all browser tabs closed; triggering graceful shutdown"
            );
            shutdown_tx.send_replace(true);
        }
    });
}

fn record_document_navigation(state: &AppState, method: &Method, headers: &HeaderMap) {
    if *method != Method::GET || is_prefetch_request(headers) {
        return;
    }
    if let Ok(mut slot) = state.pending_nav_at.lock() {
        *slot = Some(Instant::now());
    }
    // Bidirectional safeguard: if the previous WS already closed and armed an auto-exit
    // timer (rapid reload or close-before-GET race), extend it to at least RELOAD_GRACE_MS.
    if state.close_grace_ms != Some(0)
        && state.exit_pending.load(Ordering::SeqCst)
        && state.active_ws_clients.load(Ordering::SeqCst) == 0
        && !*state.shutdown_tx.borrow()
    {
        let grace_ms = state
            .close_grace_ms
            .unwrap_or(RELOAD_GRACE_MS)
            .max(RELOAD_GRACE_MS);
        schedule_auto_exit(state, grace_ms, true, true);
    }
}

pub async fn wait_for_clients_shutdown(state: &AppState, timeout: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let notified = state.clients_changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if state.active_ws_clients.load(Ordering::SeqCst) == 0 {
            return true;
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return false;
        }
        if tokio::time::timeout(remaining, notified).await.is_err() {
            return state.active_ws_clients.load(Ordering::SeqCst) == 0;
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShutdownAck {
    Clean,
    Dirty,
    Timeout,
}

async fn wait_for_shutdown_ack(socket: &mut WebSocket, timeout: Duration) -> ShutdownAck {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return ShutdownAck::Timeout;
        }
        match tokio::time::timeout(remaining, socket.recv()).await {
            Err(_) => return ShutdownAck::Timeout,
            Ok(None) | Ok(Some(Err(_))) => return ShutdownAck::Dirty,
            Ok(Some(Ok(Message::Close(Some(frame)))))
                if frame.reason == "pagehide-saved" || frame.reason == "exit-saved" =>
            {
                return ShutdownAck::Clean;
            }
            Ok(Some(Ok(Message::Close(_)))) => return ShutdownAck::Dirty,
            Ok(Some(Ok(Message::Text(text)))) if text.as_str().trim() == "shutdown_ack" => {
                let _ = socket.send(Message::Close(None)).await;
                return ShutdownAck::Clean;
            }
            Ok(Some(Ok(Message::Text(text)))) if text.as_str().trim() == "shutdown_ack_dirty" => {
                let _ = socket.send(Message::Close(None)).await;
                return ShutdownAck::Dirty;
            }
            Ok(Some(Ok(_))) => {}
        }
    }
}

pub async fn wait_for_first_connection(state: AppState, timeout: Duration) {
    if tokio::time::timeout(timeout, state.first_connection.notified())
        .await
        .is_ok()
    {
        return;
    }
    if let Ok(mut reason) = state.exit_reason.lock() {
        reason.get_or_insert("timeout");
    }
    state.shutdown_tx.send_replace(true);
}

async fn handle_ws(mut socket: WebSocket, state: AppState) {
    // notify_one retains the permit even if the timeout task hasn't started yet.
    state.first_connection.notify_one();
    let mut rx = state.events_tx.subscribe();
    let mut shutdown_rx = state.shutdown_tx.subscribe();
    let count = state.active_ws_clients.fetch_add(1, Ordering::SeqCst) + 1;
    // Any reconnect bumps the generation so a pending auto-exit timer from an older tab is ignored.
    state.exit_generation.fetch_add(1, Ordering::SeqCst);
    state.exit_pending.store(false, Ordering::SeqCst);
    if let Ok(mut slot) = state.pending_nav_at.lock() {
        *slot = None;
    }
    debug!(active_clients = count, "websocket client connected");

    if !*shutdown_rx.borrow() {
        // Subscribe first so changes during the client's initial refresh are queued.
        // Send the live disk version so fresh loads skip a redundant GET /api/file
        // while reconnects after external edits or deletion still refresh.
        let initial_msg = match read_file_with_mtime(&state.file_path).await {
            Ok(snapshot) => {
                let ver = snapshot
                    .as_ref()
                    .map_or_else(|| "missing".to_owned(), |(content, _)| version(content));
                serde_json::to_string(&WsEvent::FileChanged { version: ver })
                    .unwrap_or_else(|_| r#"{"type":"file_changed"}"#.to_owned())
            }
            Err(_) => r#"{"type":"file_changed"}"#.to_owned(),
        };
        let _ = socket.send(Message::Text(initial_msg.into())).await;
    }

    let mut ping_timer = tokio::time::interval(WS_PING_INTERVAL);
    ping_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut ping_seq: u64 = 0;
    let mut pending_ping: Option<(Vec<u8>, Instant)> = None;
    let mut rtt = RttStats::default();
    let mut clean_close = false;
    let mut graceful_pagehide = false;

    loop {
        if *shutdown_rx.borrow() {
            if !state.auto_exit_triggered.load(Ordering::SeqCst) {
                let _ = socket.send(Message::Text(SHUTDOWN_MESSAGE.into())).await;
                let ack = wait_for_shutdown_ack(
                    &mut socket,
                    Duration::from_millis(SHUTDOWN_ACK_TIMEOUT_MS),
                )
                .await;
                if ack == ShutdownAck::Clean {
                    clean_close = true;
                }
                debug!(?ack, "websocket shutdown handshake finished");
            } else {
                let _ = socket.send(Message::Close(None)).await;
            }
            break;
        }
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() {
                    break;
                }
            }
            _ = ping_timer.tick(), if pending_ping.is_none() => {
                ping_seq = ping_seq.wrapping_add(1);
                let payload = ping_seq.to_be_bytes().to_vec();
                let sent_at = Instant::now();
                pending_ping = Some((payload.clone(), sent_at));
                if socket.send(Message::Ping(payload.into())).await.is_err() {
                    break;
                }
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
                        clean_close =
                            frame.reason == "pagehide-saved" || frame.reason == "exit-saved";
                        graceful_pagehide = frame.reason == "pagehide-saved"
                            || frame.reason == "pagehide-dirty"
                            || frame.reason == "exit-saved";
                        break;
                    }
                    Some(Ok(Message::Close(None))) | None | Some(Err(_)) => break,
                    Some(Ok(Message::Pong(payload))) => {
                        if let Some((sent_payload, sent_at)) = pending_ping.take() {
                            if payload.as_ref() == sent_payload.as_slice() {
                                rtt.record(sent_at.elapsed());
                            } else {
                                pending_ping = Some((sent_payload, sent_at));
                            }
                        }
                    }
                    Some(Ok(_)) => {}
                }
            }
        }
    }

    if !clean_close {
        state.unconfirmed_close.store(true, Ordering::SeqCst);
    }
    let remaining = state.active_ws_clients.fetch_sub(1, Ordering::SeqCst) - 1;
    state.clients_changed.notify_waiters();
    debug!(active_clients = remaining, "websocket client disconnected");

    // Auto-exit after a grace period when the last browser tab closes.
    // Normal pagehide uses measured ping/pong RTT (or explicit close_grace_ms), reloads
    // detected via a fresh `GET /` navigation keep at least 3s, and unexpected drops keep
    // at least 15s so the browser can reconnect.
    if remaining == 0 && !*state.shutdown_tx.borrow() {
        let reload_in_flight = has_fresh_pending_nav(&state);
        // An outstanding ping gives a lower bound on RTT even during the first reload.
        let mut grace_ms = disconnect_grace_ms(
            state.close_grace_ms,
            graceful_pagehide,
            reload_in_flight,
            &rtt,
        );
        if let (None, Some((_, sent))) = (state.close_grace_ms, pending_ping) {
            let mut pending = RttStats::default();
            pending.record(sent.elapsed());
            grace_ms = grace_ms.max(pending.adaptive_pagehide_grace_ms());
        }
        if state.sharing && !graceful_pagehide && grace_ms > 0 {
            // Allow a browser retry after the tunnel resumes (10s backoff + HEAD probe).
            grace_ms = grace_ms.max(wedit_protocol::RESUME_GRACE.as_millis() as u64 + 15_000);
        }
        schedule_auto_exit(&state, grace_ms, graceful_pagehide, reload_in_flight);
    }
}

async fn serve_index(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    record_document_navigation(&state, &method, &headers);
    serve_embedded("index.html", &headers)
}

async fn serve_static(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    AxumPath(path): AxumPath<String>,
) -> Response {
    let trimmed = path.trim_start_matches('/');
    let target = if trimmed.is_empty() {
        "index.html"
    } else {
        trimmed
    };
    if target == "index.html" {
        record_document_navigation(&state, &method, &headers);
    }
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
pub(crate) mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    pub(crate) async fn spawn_test_server(file_path: PathBuf) -> (std::net::SocketAddr, AppState) {
        spawn_test_server_with_config(file_path, String::new(), None).await
    }

    async fn spawn_test_server_with_config(
        file_path: PathBuf,
        assets_dir: String,
        font_family: Option<String>,
    ) -> (std::net::SocketAddr, AppState) {
        spawn_test_server_with_options(
            file_path,
            assets_dir,
            font_family,
            None,
            crate::config::AutoSaveMode::Off,
        )
        .await
    }

    async fn spawn_test_server_with_options(
        file_path: PathBuf,
        assets_dir: String,
        font_family: Option<String>,
        close_grace_ms: Option<u64>,
        auto_save: crate::config::AutoSaveMode,
    ) -> (std::net::SocketAddr, AppState) {
        let base_dir = file_path.parent().unwrap().to_path_buf();
        let filename = file_path.file_name().unwrap().to_string_lossy().to_string();
        let (events_tx, _) = broadcast::channel(16);
        let (shutdown_tx, _) = watch::channel(false);
        let state = AppState {
            uploads: Default::default(),
            access_key: "test-key".into(),
            asset_key: "test-asset".to_string(),
            file_path,
            base_dir,
            filename,
            saved_changes: Arc::new(AtomicBool::new(false)),
            unconfirmed_close: Arc::new(AtomicBool::new(false)),
            last_version: Arc::new(RwLock::new(String::new())),
            events_tx,
            watcher: Arc::new(Mutex::new(None)),
            active_ws_clients: Arc::new(AtomicUsize::new(0)),
            clients_changed: Arc::new(Notify::new()),
            first_connection: Arc::new(Notify::new()),
            shutdown_tx,
            exit_generation: Arc::new(AtomicU64::new(0)),
            exit_pending: Arc::new(AtomicBool::new(false)),
            auto_exit_triggered: Arc::new(AtomicBool::new(false)),
            exit_reason: Arc::new(Mutex::new(None)),
            pending_nav_at: Arc::new(Mutex::new(None)),
            auto_save,
            json_events: false,
            close_grace_ms,
            sharing: false,
            assets_dir,
            font_family,
            font_size: None,
            line_height: None,
            content_width: None,
            text_align: None,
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
                "{method} {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wedit-Key: test-key\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}",
                b.len()
            ),
            None => format!(
                "{method} {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wedit-Key: test-key\r\nConnection: close\r\n\r\n"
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
            "POST {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wedit-Key: test-key\r\n{ct_header}Content-Length: {}\r\nConnection: close\r\n\r\n",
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

    async fn put_patch(
        addr: std::net::SocketAddr,
        base: &str,
        start: usize,
        delete: usize,
        insert: &str,
        target_hash: &str,
    ) -> (u16, serde_json::Value) {
        let payload = serde_json::json!({
            "base_version": base,
            "patch": {"start": start, "delete": delete, "insert": insert},
            "target_hash": target_hash,
        })
        .to_string();
        let (status, _, body) = http_request(addr, "PUT", "/api/file", Some(&payload)).await;
        let value = serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null);
        (status, value)
    }

    #[tokio::test]
    async fn incremental_patch_uses_utf8_byte_offsets_and_preserves_full_put() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("note.md");
        let original = "A😀B中";
        std::fs::write(&path, original).unwrap();
        let (addr, state) = spawn_test_server(path.clone()).await;

        let expected = "A好B中";
        let (status, res) = put_patch(
            addr,
            &version(original),
            1,
            4,
            "好",
            &sha256_hex(expected.as_bytes()),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(res["ok"], true);
        assert_eq!(res["version"], version(expected));
        assert_eq!(res["bytes"].as_u64().unwrap() as usize, expected.len());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), expected);
        assert_eq!(*state.last_version.read().await, version(expected));

        // Insertion exactly at the end of the file is a valid boundary.
        let appended = "A好B中!";
        let (status, res) = put_patch(
            addr,
            &version(expected),
            expected.len(),
            0,
            "!",
            &sha256_hex(appended.as_bytes()),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(res["version"], version(appended));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), appended);

        // The legacy full-content request still works with the same base_version field.
        let payload = serde_json::json!({
            "base_version": version(appended),
            "content": "全量",
        })
        .to_string();
        let (status, _, _) = http_request(addr, "PUT", "/api/file", Some(&payload)).await;
        assert_eq!(status, 200);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "全量");
    }

    #[tokio::test]
    async fn invalid_patch_requests_return_422_and_never_write() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("note.md");
        let original = "你好abc";
        std::fs::write(&path, original).unwrap();
        let (addr, _) = spawn_test_server(path.clone()).await;
        let base = version(original);
        let valid_hash = sha256_hex("您好abc".as_bytes());

        let invalid_payloads = vec![
            // start beyond EOF
            serde_json::json!({
                "base_version": base,
                "patch": {"start": 100, "delete": 0, "insert": "x"},
                "target_hash": valid_hash,
            }),
            // delete extends beyond EOF
            serde_json::json!({
                "base_version": base,
                "patch": {"start": 3, "delete": 100, "insert": "x"},
                "target_hash": valid_hash,
            }),
            // start inside a multi-byte UTF-8 character
            serde_json::json!({
                "base_version": base,
                "patch": {"start": 1, "delete": 0, "insert": "x"},
                "target_hash": valid_hash,
            }),
            // end inside a multi-byte UTF-8 character
            serde_json::json!({
                "base_version": base,
                "patch": {"start": 0, "delete": 1, "insert": "x"},
                "target_hash": valid_hash,
            }),
            // target_hash does not match the patched result
            serde_json::json!({
                "base_version": base,
                "patch": {"start": 0, "delete": 3, "insert": "您"},
                "target_hash": sha256_hex("错误abc".as_bytes()),
            }),
            // uppercase hex is not the required lowercase form
            serde_json::json!({
                "base_version": base,
                "patch": {"start": 0, "delete": 3, "insert": "您"},
                "target_hash": "A".repeat(64),
            }),
            // malformed hashes
            serde_json::json!({
                "base_version": base,
                "patch": {"start": 0, "delete": 3, "insert": "您"},
                "target_hash": "abcd",
            }),
            serde_json::json!({
                "base_version": base,
                "patch": {"start": 0, "delete": 3, "insert": "您"},
                "target_hash": "z".repeat(64),
            }),
            // target_hash is required for patch
            serde_json::json!({
                "base_version": base,
                "patch": {"start": 0, "delete": 3, "insert": "您"},
            }),
            // patch fields are required
            serde_json::json!({
                "base_version": base,
                "patch": {"start": 0, "delete": 3},
                "target_hash": valid_hash,
            }),
            // content and patch are mutually exclusive
            serde_json::json!({
                "base_version": base,
                "content": "全量",
                "patch": {"start": 0, "delete": 3, "insert": "您"},
                "target_hash": valid_hash,
            }),
            // target_hash belongs to patch mode only
            serde_json::json!({
                "base_version": base,
                "content": "全量",
                "target_hash": valid_hash,
            }),
            // neither content nor patch
            serde_json::json!({"base_version": base}),
        ];

        for payload in invalid_payloads {
            let (status, _, _) =
                http_request(addr, "PUT", "/api/file", Some(&payload.to_string())).await;
            assert_eq!(status, 422, "payload should be rejected: {payload}");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        }
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn repeated_patch_to_same_target_is_idempotent() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("note.md");
        let original = "abcdef";
        std::fs::write(&path, original).unwrap();
        let (addr, state) = spawn_test_server(path.clone()).await;
        let base = version(original);
        let target = "abc!";
        let target_hash = sha256_hex(target.as_bytes());

        // Replaying this patch against the target would be out of bounds, so idempotency
        // must be recognized from the target hash before re-validating patch bounds.
        let (status, res) = put_patch(addr, &base, 3, 3, "!", &target_hash).await;
        assert_eq!(status, 200);
        assert_eq!(res["ok"], true);
        assert_eq!(res["version"], version(target));
        assert_eq!(res["bytes"].as_u64().unwrap() as usize, target.len());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), target);

        #[cfg(unix)]
        let inode = {
            use std::os::unix::fs::MetadataExt;
            std::fs::metadata(&path).unwrap().ino()
        };

        let (status, res) = put_patch(addr, &base, 3, 3, "!", &target_hash).await;
        assert_eq!(status, 200);
        assert_eq!(res["ok"], true);
        assert_eq!(res["version"], version(target));
        assert_eq!(res["bytes"].as_u64().unwrap() as usize, target.len());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), target);
        assert_eq!(*state.last_version.read().await, version(target));
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(std::fs::metadata(&path).unwrap().ino(), inode);
        }
    }

    #[tokio::test]
    async fn replay_full_put_after_create_or_update_does_not_replace_or_notify_twice() {
        for creating in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let path = tmp.path().join("note.md");
            let base = if creating {
                "missing".to_owned()
            } else {
                std::fs::write(&path, "old").unwrap();
                version("old")
            };
            let (addr, state) = spawn_test_server(path.clone()).await;
            let mut events = state.events_tx.subscribe();

            assert_eq!(save(addr, &base, "new").await, 200);
            assert!(matches!(
                events.try_recv().unwrap(),
                WsEvent::FileChanged { version: event_version } if event_version == version("new")
            ));
            #[cfg(unix)]
            let inode = {
                use std::os::unix::fs::MetadataExt;
                std::fs::metadata(&path).unwrap().ino()
            };
            assert!(state.saved_changes.load(Ordering::Relaxed));

            let payload = serde_json::json!({"base_version": base, "content": "new"}).to_string();
            let (status, _, body) = http_request(addr, "PUT", "/api/file", Some(&payload)).await;
            assert_eq!(status, 200);
            let res: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(res["ok"], true);
            assert_eq!(res["version"], version("new"));
            assert_eq!(res["bytes"], 3);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                assert_eq!(std::fs::metadata(&path).unwrap().ino(), inode);
            }
            assert!(events.try_recv().is_err());
            assert!(state.saved_changes.load(Ordering::Relaxed));

            assert_eq!(save(addr, &base, "other").await, 409);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
            assert!(events.try_recv().is_err());
        }
    }

    #[tokio::test]
    async fn concurrent_patches_from_same_base_only_commit_once() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("note.md");
        let original = "0123456789";
        std::fs::write(&path, original).unwrap();
        let (addr, _) = spawn_test_server(path.clone()).await;
        let base = version(original);
        let left = "A123456789";
        let right = "B123456789";
        let left_payload = serde_json::json!({
            "base_version": base,
            "patch": {"start": 0, "delete": 1, "insert": "A"},
            "target_hash": sha256_hex(left.as_bytes()),
        })
        .to_string();
        let right_payload = serde_json::json!({
            "base_version": base,
            "patch": {"start": 0, "delete": 1, "insert": "B"},
            "target_hash": sha256_hex(right.as_bytes()),
        })
        .to_string();

        let ((left_status, _, _), (right_status, _, _)) = tokio::join!(
            http_request(addr, "PUT", "/api/file", Some(&left_payload)),
            http_request(addr, "PUT", "/api/file", Some(&right_payload)),
        );
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(matches!(
            ((left_status, right_status), content.as_str()),
            ((200, 409), "A123456789") | ((409, 200), "B123456789")
        ));
    }

    #[tokio::test]
    async fn stale_patch_base_conflicts_without_writing() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("note.md");
        std::fs::write(&path, "base").unwrap();
        let (addr, _) = spawn_test_server(path.clone()).await;
        let target = "Xase";
        let (status, _) = put_patch(
            addr,
            &version("stale"),
            0,
            1,
            "X",
            &sha256_hex(target.as_bytes()),
        )
        .await;
        assert_eq!(status, 409);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "base");

        std::fs::remove_file(&path).unwrap();
        let (status, _) = put_patch(
            addr,
            &version("base"),
            0,
            1,
            "X",
            &sha256_hex(target.as_bytes()),
        )
        .await;
        assert_eq!(status, 409);
        assert!(!path.exists());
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

        std::fs::write(docs_dir.join(".env"), "private").unwrap();
        for target in [
            "/api/assets/images/pic.svg",
            "/api/assets/.env?s=test-asset",
            "/api/custom.css",
        ] {
            assert_eq!(http_request(addr, "GET", target, None).await.0, 403);
        }
        assert_eq!(
            http_request(addr, "GET", "/api/custom.css?s=test-asset", None)
                .await
                .0,
            200
        );
        let (status, _, _) = http_upload(
            addr,
            "/api/upload?filename=note.html",
            Some("text/html"),
            b"example",
        )
        .await;
        assert_eq!(status, 200);
        let (status, headers, _) =
            http_request(addr, "GET", "/api/assets/note.html?s=test-asset", None).await;
        assert_eq!(status, 200);
        assert!(headers
            .to_lowercase()
            .contains("content-disposition: attachment"));

        let (status, headers, body) =
            http_request(addr, "GET", "/api/assets/images/pic.svg?s=test-asset", None).await;
        assert_eq!(status, 200);
        assert!(headers
            .to_ascii_lowercase()
            .contains("cache-control: no-store"));
        assert!(headers
            .to_lowercase()
            .contains("content-security-policy: sandbox"));
        assert!(headers.to_lowercase().contains("image/svg+xml"));
        assert_eq!(body, b"<svg></svg>");

        let (status, _, _) =
            http_request(addr, "GET", "/api/assets/images/pic.svg?s=old-asset", None).await;
        assert_eq!(status, 403);

        let (status, _, _) =
            http_request(addr, "GET", "/api/assets/../secret.txt?s=test-asset", None).await;
        assert_eq!(status, 403);

        let (status, _, _) = http_request(
            addr,
            "GET",
            "/api/assets/%2e%2e/secret.txt?s=test-asset",
            None,
        )
        .await;
        assert_eq!(status, 403);

        #[cfg(unix)]
        {
            let (status, _, _) =
                http_request(addr, "GET", "/api/assets/escape.txt?s=test-asset", None).await;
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
    async fn api_get_file_reports_auto_save_mode() {
        let tmp = tempfile::tempdir().unwrap();
        let (addr, _) = spawn_test_server(tmp.path().join("note.md")).await;
        let (status, _, body) = http_request(addr, "GET", "/api/file", None).await;
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["config"]["auto_save"], "off");

        for (mode, expected) in [
            (crate::config::AutoSaveMode::Markdown, "md"),
            (crate::config::AutoSaveMode::All, "all"),
        ] {
            let (addr, _) = spawn_test_server_with_options(
                tmp.path().join(format!("{expected}.md")),
                String::new(),
                None,
                None,
                mode,
            )
            .await;
            let (status, _, body) = http_request(addr, "GET", "/api/file", None).await;
            assert_eq!(status, 200);
            let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(parsed["config"]["auto_save"], expected);
        }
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

        let (get_status, _, get_body) = http_request(
            addr,
            "GET",
            "/api/assets/assets/images/diagram.webp?s=test-asset",
            None,
        )
        .await;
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
        let req = "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wedit-Key: test-key\r\nAccept-Encoding: gzip, br\r\nConnection: close\r\n\r\n";
        let (status, gz_headers, gz_body) = http_raw(addr, req.as_bytes()).await;
        assert_eq!(status, 200);
        let lower_gz = gz_headers.to_ascii_lowercase();
        assert!(lower_gz.contains("content-encoding: gzip"));
        assert!(lower_gz.contains("vary: accept-encoding"));
        assert!(lower_gz.contains("cache-control: no-cache"));

        let mut decoded = Vec::new();
        std::io::Read::read_to_end(&mut GzDecoder::new(gz_body.as_slice()), &mut decoded).unwrap();
        assert_eq!(decoded, plain_body);

        // Hashed asset under ./assets/ gets immutable long-term cache header
        let html = String::from_utf8_lossy(&plain_body);
        let rel_start = html
            .find("./assets/")
            .expect("index.html must reference ./assets/ for reverse-proxy subpath compatibility");
        let rest = &html[rel_start + 1..];
        let end = rest.find('"').expect("asset url closing quote");
        let asset_url = &rest[..end];
        let asset_req = format!(
            "GET {asset_url} HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wedit-Key: test-key\r\nAccept-Encoding: gzip\r\nConnection: close\r\n\r\n"
        );
        let (status, asset_headers, _) = http_raw(addr, asset_req.as_bytes()).await;
        assert_eq!(status, 200);
        let lower_asset = asset_headers.to_ascii_lowercase();
        assert!(lower_asset.contains("cache-control: public, max-age=31536000, immutable"));
        assert!(lower_asset.contains("content-encoding: gzip"));
    }

    #[test]
    fn adaptive_pagehide_grace_tracks_rtt_and_jitter() {
        let no_samples = RttStats::default();
        assert_eq!(
            no_samples.adaptive_pagehide_grace_ms(),
            crate::config::DEFAULT_CLOSE_GRACE_MS
        );

        let mut low_latency = RttStats::default();
        low_latency.record(Duration::from_micros(500));
        assert_eq!(low_latency.adaptive_pagehide_grace_ms(), 150);

        let mut weak = RttStats::default();
        weak.record(Duration::from_millis(300));
        assert_eq!(weak.adaptive_pagehide_grace_ms(), 1800);
        let stable = weak.adaptive_pagehide_grace_ms();
        weak.record(Duration::from_millis(600));
        assert!(
            weak.adaptive_pagehide_grace_ms() > stable,
            "jitter should widen the reconnect grace window"
        );
    }

    #[test]
    fn disconnect_grace_distinguishes_pagehide_reload_and_unexpected_drop() {
        let mut rtt = RttStats::default();
        rtt.record(Duration::from_millis(100)); // adaptive = 6 * 100ms

        assert_eq!(disconnect_grace_ms(Some(500), true, false, &rtt), 500);
        assert_eq!(
            disconnect_grace_ms(Some(500), true, true, &rtt),
            RELOAD_GRACE_MS
        );
        assert_eq!(disconnect_grace_ms(Some(5_000), true, true, &rtt), 5_000);
        assert_eq!(
            disconnect_grace_ms(Some(500), false, false, &rtt),
            UNEXPECTED_DISCONNECT_GRACE_MS
        );
        assert_eq!(
            disconnect_grace_ms(Some(20_000), false, false, &rtt),
            20_000
        );
        assert_eq!(disconnect_grace_ms(Some(0), true, false, &rtt), 0);
        assert_eq!(disconnect_grace_ms(Some(0), true, true, &rtt), 0);
        assert_eq!(disconnect_grace_ms(Some(0), false, false, &rtt), 0);
        assert_eq!(disconnect_grace_ms(None, true, false, &rtt), 600);
        assert_eq!(disconnect_grace_ms(None, true, true, &rtt), RELOAD_GRACE_MS);
        let no_samples = RttStats::default();
        assert_eq!(
            disconnect_grace_ms(None, true, false, &no_samples),
            crate::config::DEFAULT_CLOSE_GRACE_MS
        );
        assert_eq!(
            disconnect_grace_ms(None, true, true, &no_samples),
            RELOAD_GRACE_MS
        );
        assert_eq!(
            disconnect_grace_ms(None, false, false, &no_samples),
            UNEXPECTED_DISCONNECT_GRACE_MS
        );
    }

    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::{client_async, tungstenite::Message as Frame, WebSocketStream};

    fn ws_request(addr: std::net::SocketAddr) -> axum::http::Request<()> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let mut req = format!("ws://{addr}/ws").into_client_request().unwrap();
        req.headers_mut()
            .insert(header::ORIGIN, format!("http://{addr}").parse().unwrap());
        req.headers_mut().insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            "wedit, key.test-key".parse().unwrap(),
        );
        req
    }

    async fn connect_ws(addr: std::net::SocketAddr) -> WebSocketStream<TcpStream> {
        let stream = TcpStream::connect(addr).await.unwrap();
        let (mut ws, _) = client_async(ws_request(addr), stream).await.unwrap();
        let initial = next_frame(&mut ws).await.into_text().unwrap();
        let msg: serde_json::Value = serde_json::from_str(&initial).unwrap();
        assert_eq!(msg["type"], "file_changed");
        assert!(msg["version"].as_str().is_some_and(|v| !v.is_empty()));
        ws
    }

    async fn next_frame(ws: &mut WebSocketStream<TcpStream>) -> Frame {
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let frame = ws.next().await.unwrap().unwrap();
                if !frame.is_ping() {
                    return frame;
                }
            }
        })
        .await
        .unwrap()
    }

    async fn wait_for_active_clients(state: &AppState, expected: usize) {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if state.active_ws_clients.load(Ordering::SeqCst) == expected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("timed out waiting for active websocket count");
    }

    #[tokio::test]
    async fn wait_for_clients_shutdown_respects_timeout_and_disconnect() {
        let tmp = tempfile::tempdir().unwrap();
        let (_, state) = spawn_test_server(tmp.path().join("note.md")).await;

        state.active_ws_clients.store(1, Ordering::SeqCst);
        assert!(!wait_for_clients_shutdown(&state, Duration::from_millis(30)).await);

        state.active_ws_clients.store(1, Ordering::SeqCst);
        let waiter_state = state.clone();
        let waiter = tokio::spawn(async move {
            wait_for_clients_shutdown(&waiter_state, Duration::from_secs(2)).await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        state.active_ws_clients.store(0, Ordering::SeqCst);
        state.clients_changed.notify_waiters();
        let done = tokio::time::timeout(Duration::from_millis(500), waiter)
            .await
            .unwrap()
            .unwrap();
        assert!(done);
    }

    #[tokio::test]
    async fn first_connection_cancels_startup_timeout() {
        let tmp = tempfile::tempdir().unwrap();
        let (addr, state) = spawn_test_server(tmp.path().join("note.md")).await;
        let _ws = connect_ws(addr).await;
        wait_for_first_connection(state.clone(), Duration::ZERO).await;
        assert!(!*state.shutdown_tx.borrow());
    }

    #[tokio::test]
    async fn reconnect_invalidates_pending_exit_timer() {
        let tmp = tempfile::tempdir().unwrap();
        let (addr, state) = spawn_test_server_with_options(
            tmp.path().join("note.md"),
            String::new(),
            None,
            Some(200),
            crate::config::AutoSaveMode::Off,
        )
        .await;

        let mut first = connect_ws(addr).await;
        let close = tokio_tungstenite::tungstenite::protocol::CloseFrame {
            code: 1000.into(),
            reason: "pagehide-saved".into(),
        };
        first.close(Some(close.clone())).await.unwrap();
        wait_for_active_clients(&state, 0).await;

        // Drop the second connection before the first timer fires. Its own
        // unexpected-disconnect grace must not be shortened by the first timer.
        let second = connect_ws(addr).await;
        drop(second);
        wait_for_active_clients(&state, 0).await;
        let mut shutdown = state.shutdown_tx.subscribe();
        assert!(
            tokio::time::timeout(Duration::from_millis(350), shutdown.changed())
                .await
                .is_err()
        );
        let mut last = connect_ws(addr).await;
        last.close(Some(close)).await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), shutdown.changed())
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn shutdown_broadcast_waits_for_plain_ack_or_disconnect() {
        let tmp = tempfile::tempdir().unwrap();
        let (addr, state) = spawn_test_server(tmp.path().join("note.md")).await;
        let mut ack_client = connect_ws(addr).await;
        let mut drop_client = connect_ws(addr).await;
        state.shutdown_tx.send_replace(true);
        for client in [&mut ack_client, &mut drop_client] {
            assert_eq!(next_frame(client).await, Frame::text(SHUTDOWN_MESSAGE));
        }
        assert!(!wait_for_clients_shutdown(&state, Duration::from_millis(50)).await);
        ack_client.send(Frame::text("shutdown_ack")).await.unwrap();
        assert!(next_frame(&mut ack_client).await.is_close());
        wait_for_active_clients(&state, 1).await;
        drop(drop_client);
        assert!(wait_for_clients_shutdown(&state, Duration::from_secs(1)).await);
    }

    #[tokio::test]
    async fn access_is_required_before_reading_or_upgrading() {
        let tmp = tempfile::tempdir().unwrap();
        let (addr, state) = spawn_test_server(tmp.path().join(".env")).await;
        for route in [
            "GET /api/file",
            "HEAD /api/file",
            "PUT /api/file",
            "POST /api/upload",
            "POST /api/exit",
            "POST /api/cursor",
        ] {
            for key in ["", "X-Wedit-Key: test-asset\r\n"] {
                let req =
                    format!("{route} HTTP/1.1\r\nHost: {addr}\r\n{key}Connection: close\r\n\r\n");
                assert_eq!(http_raw(addr, req.as_bytes()).await.0, 403);
            }
        }
        // WebSocket without valid key is rejected, even when Origin matches.
        for protocol in ["wedit", "wedit, key.test-asset"] {
            let mut req = ws_request(addr);
            req.headers_mut()
                .insert(header::SEC_WEBSOCKET_PROTOCOL, protocol.parse().unwrap());
            let error = client_async(req, TcpStream::connect(addr).await.unwrap())
                .await
                .unwrap_err();
            assert!(
                matches!(error, tokio_tungstenite::tungstenite::Error::Http(res) if res.status() == 403)
            );
        }
        assert_eq!(state.active_ws_clients.load(Ordering::SeqCst), 0);

        // Reverse proxy rewriting Host (Origin != Host) still works with a valid key.
        let mut proxied_req = ws_request(addr);
        proxied_req
            .headers_mut()
            .insert(header::ORIGIN, "https://edit.example.com".parse().unwrap());
        let (mut ws, _) = client_async(proxied_req, TcpStream::connect(addr).await.unwrap())
            .await
            .expect("proxied websocket with valid key should succeed");
        ws.close(None).await.unwrap();

        std::fs::write(tmp.path().join("a.png"), b"x").unwrap();
        assert_eq!(
            http_request(addr, "GET", "/api/assets/a.png?s=test-asset", None)
                .await
                .0,
            403
        );
        assert_eq!(
            http_upload(addr, "/api/upload?filename=a.png", None, b"x")
                .await
                .0,
            403
        );
        let (status, headers, _) = http_request(addr, "GET", "/api/file", None).await;
        assert_eq!(status, 200);
        let headers = headers.to_lowercase();
        for field in [
            "cache-control: no-store",
            "referrer-policy: no-referrer",
            "frame-ancestors 'none'",
            "nosniff",
        ] {
            assert!(headers.contains(field));
        }
    }

    #[tokio::test]
    async fn resource_urls_work_without_the_edit_key() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("a.png"), b"pic").unwrap();
        let (addr, _) = spawn_test_server(tmp.path().join("note.md")).await;
        assert_eq!(http_request(addr, "HEAD", "/api/file", None).await.0, 200);
        let (_, _, body) = http_request(addr, "GET", "/api/file", None).await;
        let file: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let key = file["asset_key"].as_str().unwrap();
        for path in ["assets/a.png", "custom.css"] {
            let req = format!(
                "GET /api/{path}?s={key} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
            );
            assert_eq!(http_raw(addr, req.as_bytes()).await.0, 200);
        }
    }

    #[tokio::test]
    async fn reload_navigation_extends_pagehide_grace_while_tab_close_stays_fast() {
        let tmp = tempfile::tempdir().unwrap();
        let (addr, state) = spawn_test_server_with_options(
            tmp.path().join("note.md"),
            String::new(),
            None,
            Some(150),
            crate::config::AutoSaveMode::Off,
        )
        .await;

        let close = tokio_tungstenite::tungstenite::protocol::CloseFrame {
            code: 1000.into(),
            reason: "pagehide-saved".into(),
        };

        // Reload: browser fetches GET / before the old document fires pagehide.
        let mut first = connect_ws(addr).await;
        let (status, _, _) = http_request(addr, "GET", "/", None).await;
        assert_eq!(status, 200);
        first.close(Some(close.clone())).await.unwrap();
        wait_for_active_clients(&state, 0).await;

        let mut shutdown = state.shutdown_tx.subscribe();
        assert!(
            tokio::time::timeout(Duration::from_millis(350), shutdown.changed())
                .await
                .is_err(),
            "in-flight reload must not trigger the short 150ms tab-close exit"
        );

        // New tab connects and claims the pending navigation; a real tab close afterwards
        // has no pending GET / and still exits quickly (~150ms).
        let mut reloaded = connect_ws(addr).await;
        reloaded.close(Some(close)).await.unwrap();
        tokio::time::timeout(Duration::from_millis(500), shutdown.changed())
            .await
            .expect("real tab close should stay fast")
            .unwrap();
        assert!(state.auto_exit_triggered.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn late_and_repeated_get_requests_extend_armed_auto_exit() {
        let tmp = tempfile::tempdir().unwrap();
        let (addr, state) = spawn_test_server_with_options(
            tmp.path().join("note.md"),
            String::new(),
            None,
            Some(150),
            crate::config::AutoSaveMode::Off,
        )
        .await;

        let close = tokio_tungstenite::tungstenite::protocol::CloseFrame {
            code: 1000.into(),
            reason: "pagehide-saved".into(),
        };

        // Simulate close-before-GET race: old WS closes first, arming the 150ms timer,
        // then rapid GET / requests arrive before it fires.
        let mut ws = connect_ws(addr).await;
        ws.close(Some(close)).await.unwrap();
        wait_for_active_clients(&state, 0).await;
        tokio::time::sleep(Duration::from_millis(40)).await;

        for _ in 0..3 {
            let (status, _, _) = http_request(addr, "GET", "/", None).await;
            assert_eq!(status, 200);
            tokio::time::sleep(Duration::from_millis(80)).await;
        }

        let mut shutdown = state.shutdown_tx.subscribe();
        assert!(
            tokio::time::timeout(Duration::from_millis(200), shutdown.changed())
                .await
                .is_err(),
            "repeated GET / should keep extending the armed auto-exit timer"
        );
        assert!(!*state.shutdown_tx.borrow());

        // Reconnecting cancels the pending auto-exit cleanly.
        let _reconnected = connect_ws(addr).await;
        assert!(!state.exit_pending.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn prefetch_head_and_expired_navigation_do_not_delay_tab_close() {
        let tmp = tempfile::tempdir().unwrap();
        let (addr, state) = spawn_test_server_with_options(
            tmp.path().join("note.md"),
            String::new(),
            None,
            Some(150),
            crate::config::AutoSaveMode::Off,
        )
        .await;

        // Expired navigation timestamp must be ignored and cleared.
        *state.pending_nav_at.lock().unwrap() =
            Some(Instant::now() - PENDING_NAV_TTL - Duration::from_secs(1));
        assert!(!has_fresh_pending_nav(&state));
        assert!(state.pending_nav_at.lock().unwrap().is_none());

        let mut ws = connect_ws(addr).await;
        let prefetch_req =
            "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wedit-Key: test-key\r\nSec-Purpose: prefetch\r\nConnection: close\r\n\r\n";
        let (status, _, _) = http_raw(addr, prefetch_req.as_bytes()).await;
        assert_eq!(status, 200);
        let head_req = "HEAD / HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Wedit-Key: test-key\r\nConnection: close\r\n\r\n";
        let (status, _, _) = http_raw(addr, head_req.as_bytes()).await;
        assert_eq!(status, 200);

        let close = tokio_tungstenite::tungstenite::protocol::CloseFrame {
            code: 1000.into(),
            reason: "pagehide-saved".into(),
        };
        let mut shutdown = state.shutdown_tx.subscribe();
        ws.close(Some(close)).await.unwrap();
        tokio::time::timeout(Duration::from_millis(500), shutdown.changed())
            .await
            .expect("prefetch and HEAD must not delay tab close")
            .unwrap();
    }

    #[tokio::test]
    async fn auto_exit_shutdown_does_not_send_window_close_message() {
        let tmp = tempfile::tempdir().unwrap();
        let (addr, state) = spawn_test_server(tmp.path().join("note.md")).await;

        state.auto_exit_triggered.store(true, Ordering::SeqCst);
        state.shutdown_tx.send_replace(true);

        let stream = TcpStream::connect(addr).await.unwrap();
        let (mut ws, _) = client_async(ws_request(addr), stream).await.unwrap();
        let next = tokio::time::timeout(Duration::from_secs(1), ws.next())
            .await
            .unwrap();
        match next {
            None | Some(Ok(Frame::Close(_))) => {}
            other => panic!("auto-exit must not send shutdown message to close tab, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn post_exit_triggers_shutdown_with_reason() {
        let tmp = tempfile::tempdir().unwrap();
        let (addr, state) = spawn_test_server(tmp.path().join("note.md")).await;

        let (status, _, _) =
            http_request(addr, "POST", "/api/exit", Some(r#"{"reason":"saved"}"#)).await;
        assert_eq!(status, 204);
        assert!(*state.shutdown_tx.borrow());
        assert_eq!(*state.exit_reason.lock().unwrap(), Some("saved"));
    }

    #[tokio::test]
    async fn shutdown_ack_marks_clean_close_while_dirty_ack_marks_unconfirmed() {
        // 1. Clean shutdown_ack keeps unconfirmed_close = false
        let tmp = tempfile::tempdir().unwrap();
        let (addr, state) = spawn_test_server(tmp.path().join("clean.md")).await;
        let mut ws = connect_ws(addr).await;
        state.shutdown_tx.send_replace(true);
        let msg = next_frame(&mut ws).await;
        assert_eq!(msg.into_text().unwrap(), SHUTDOWN_MESSAGE);
        ws.send(Frame::Text("shutdown_ack".into())).await.unwrap();
        assert!(wait_for_clients_shutdown(&state, Duration::from_secs(1)).await);
        assert!(!state.unconfirmed_close.load(Ordering::SeqCst));

        // 2. Dirty shutdown_ack_dirty sets unconfirmed_close = true
        let (addr2, state2) = spawn_test_server(tmp.path().join("dirty.md")).await;
        let mut ws2 = connect_ws(addr2).await;
        state2.shutdown_tx.send_replace(true);
        let msg2 = next_frame(&mut ws2).await;
        assert_eq!(msg2.into_text().unwrap(), SHUTDOWN_MESSAGE);
        ws2.send(Frame::Text("shutdown_ack_dirty".into()))
            .await
            .unwrap();
        assert!(wait_for_clients_shutdown(&state2, Duration::from_secs(1)).await);
        assert!(state2.unconfirmed_close.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn ws_initial_file_changed_reports_live_disk_version() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("note.md");
        std::fs::write(&file, "v1 content").unwrap();
        let (addr, _state) = spawn_test_server(file.clone()).await;

        let read_initial_msg = |addr| async move {
            let stream = TcpStream::connect(addr).await.unwrap();
            let (mut ws, _) = client_async(ws_request(addr), stream).await.unwrap();
            let initial = next_frame(&mut ws).await.into_text().unwrap();
            serde_json::from_str::<serde_json::Value>(&initial).unwrap()
        };

        // 1. Matches GET /api/file version on initial load.
        let (status, _, body) = http_request(addr, "GET", "/api/file", None).await;
        assert_eq!(status, 200);
        let file_json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let msg1 = read_initial_msg(addr).await;
        assert_eq!(
            msg1,
            serde_json::json!({
                "type": "file_changed",
                "version": file_json["version"],
            })
        );

        // 2. Reflects an external disk edit immediately even without a watcher update.
        std::fs::write(&file, "v2 content").unwrap();
        let msg2 = read_initial_msg(addr).await;
        assert_eq!(
            msg2,
            serde_json::json!({
                "type": "file_changed",
                "version": version("v2 content"),
            })
        );

        // 3. Reports "missing" when the file has been deleted.
        std::fs::remove_file(&file).unwrap();
        let msg3 = read_initial_msg(addr).await;
        assert_eq!(
            msg3,
            serde_json::json!({
                "type": "file_changed",
                "version": "missing",
            })
        );
    }
}
