use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use tokio::process::Command;
use tracing::{info, warn};

const CURL_CONNECT_TIMEOUT_SECS: &str = "10";
const CURL_MAX_TIME_SECS: &str = "30";

pub fn default_cache_dir() -> Option<PathBuf> {
    let xdg = std::env::var_os("XDG_CACHE_HOME");
    let home = std::env::var_os("HOME");
    default_cache_dir_with(xdg.as_deref(), home.as_deref())
}

pub fn default_cache_dir_with(xdg: Option<&OsStr>, home: Option<&OsStr>) -> Option<PathBuf> {
    if let Some(dir) = xdg.filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir).join("wedit").join("themes"));
    }
    home.filter(|v| !v.is_empty())
        .map(|dir| PathBuf::from(dir).join(".cache").join("wedit").join("themes"))
}

pub fn is_http_url(spec: &str) -> bool {
    let trimmed = spec.trim();
    trimmed.starts_with("https://") || trimmed.starts_with("http://")
}

fn looks_like_css(body: &str) -> bool {
    let trimmed = body.trim_start();
    !trimmed.is_empty()
        && !trimmed.starts_with("<!")
        && !trimmed.to_ascii_lowercase().starts_with("<html")
}

async fn fetch_url_css(url: &str) -> Result<String, String> {
    let output = Command::new("curl")
        .args([
            "-fsSL",
            "--connect-timeout",
            CURL_CONNECT_TIMEOUT_SECS,
            "--max-time",
            CURL_MAX_TIME_SECS,
            url,
        ])
        .stdin(Stdio::null())
        .output()
        .await
        .map_err(|e| format!("failed to run curl: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "curl failed ({}): {}",
            output.status,
            stderr.trim()
        ));
    }

    let css = String::from_utf8(output.stdout).map_err(|e| format!("invalid UTF-8 CSS: {e}"))?;
    if !looks_like_css(&css) {
        return Err("response does not look like CSS".to_string());
    }
    Ok(css)
}

fn write_cache_atomic(path: &Path, content: &str) -> std::io::Result<()> {
    use std::io::Write;
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("cache path has no parent"))?;
    std::fs::create_dir_all(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(content.as_bytes())?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

/// Loads a theme CSS from an `http(s)://` URL (with local disk caching) or a local file path.
pub async fn load_theme_css(spec: &str) -> Result<String, String> {
    let trimmed = spec.trim();
    if !is_http_url(trimmed) {
        let path = crate::config::expand_tilde(trimmed);
        return tokio::fs::read_to_string(&path)
            .await
            .map_err(|e| format!("failed to read theme file {}: {e}", path.display()));
    }

    let cache_key = crate::server::version(trimmed);
    let cache_path = default_cache_dir().map(|dir| dir.join(format!("{cache_key}.css")));
    if let Some(path) = cache_path.as_ref() {
        if let Ok(cached) = tokio::fs::read_to_string(path).await {
            if looks_like_css(&cached) {
                return Ok(cached);
            }
        }
    }

    let css = fetch_url_css(trimmed).await?;
    info!(url = %trimmed, bytes = css.len(), "downloaded remote theme");

    if let Some(path) = cache_path {
        let css_clone = css.clone();
        if let Err(err) = tokio::task::spawn_blocking(move || write_cache_atomic(&path, &css_clone))
            .await
            .map_err(std::io::Error::other)
            .and_then(|r| r)
        {
            warn!(url = %trimmed, error = %err, "failed to cache downloaded theme");
        }
    }

    Ok(css)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_http_urls() {
        assert!(is_http_url("https://example.com/theme.css"));
        assert!(is_http_url("  http://localhost:8000/a.css "));
        assert!(!is_http_url("~/themes/custom.css"));
        assert!(!is_http_url("./theme.css"));
        assert!(!is_http_url("/etc/wedit/theme.css"));
    }

    #[test]
    fn resolves_cache_dir_with_xdg_priority() {
        assert_eq!(
            default_cache_dir_with(Some(OsStr::new("/tmp/xdg")), Some(OsStr::new("/home/u"))),
            Some(PathBuf::from("/tmp/xdg/wedit/themes"))
        );
        assert_eq!(
            default_cache_dir_with(None, Some(OsStr::new("/home/u"))),
            Some(PathBuf::from("/home/u/.cache/wedit/themes"))
        );
    }

    #[test]
    fn rejects_html_responses() {
        assert!(looks_like_css(":root { --bg-page: #111; }"));
        assert!(!looks_like_css(""));
        assert!(!looks_like_css("   <!DOCTYPE html><html>404</html>"));
        assert!(!looks_like_css("<html>Not Found</html>"));
    }
}
