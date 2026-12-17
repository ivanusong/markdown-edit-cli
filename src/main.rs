mod config;
mod network;
mod opener;
mod server;
mod theme;
mod watcher;

use std::net::IpAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use clap::Parser;
use tokio::net::TcpListener;
use tokio::sync::{broadcast, watch, Notify, RwLock};
use tracing::{error, info, warn};

use opener::{close_rex_forwards, find_rex_forwards, open_browser, resolve_rex_mode};
use server::{read_file_with_mtime, router, AppState};
use watcher::spawn_watcher;

const VERSION: &str = match option_env!("WEDIT_VERSION") {
    Some(v) if !v.is_empty() => v,
    _ => env!("CARGO_PKG_VERSION"),
};

#[derive(Parser, Debug)]
#[command(name = "wedit", version = VERSION, about = "Live web editor for Markdown, code and configuration files")]
struct Cli {
    /// UTF-8 text file path to edit
    file: PathBuf,

    /// Path to config TOML file (defaults to $XDG_CONFIG_HOME/wedit/config.toml or ~/.config/wedit/config.toml)
    #[arg(long)]
    config: Option<PathBuf>,

    /// Port to listen on (defaults to first available in 4101-4199; 0 for system-assigned free port)
    #[arg(long)]
    port: Option<u16>,

    /// Bind only this host, disabling automatic Tailscale/LAN access
    #[arg(long)]
    host: Option<String>,

    /// Subdirectory relative to document directory for uploaded assets (default: same directory)
    #[arg(long)]
    assets_dir: Option<String>,

    /// CSS theme (`https://...` URL with local cache, or local `.css` path)
    #[arg(long)]
    theme: Option<String>,

    /// Do not automatically open the browser; only print the URL
    #[arg(long)]
    no_open: bool,

    /// Force enabling Rex remote browser opening
    #[arg(long, conflicts_with = "no_rex")]
    rex: bool,

    /// Disable Rex remote browser opening
    #[arg(long, conflicts_with = "rex")]
    no_rex: bool,

    /// Keep running after all browser tabs are closed
    #[arg(long)]
    keep_alive: bool,

    /// Show verbose logs for debugging
    #[arg(short, long)]
    verbose: bool,
}

fn init_logging(verbose: bool) {
    let default_level = if verbose { "debug" } else { "warn" };
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(default_level));
    tracing_subscriber::fmt()
        .compact()
        .with_target(false)
        .without_time()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .init();
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            Component::Normal(s) => out.push(s),
        }
    }
    out
}

fn resolve_target_file(input: &Path) -> Result<(PathBuf, PathBuf, String), String> {
    let abs = if input.is_absolute() {
        normalize_lexical(input)
    } else {
        let cwd = std::env::current_dir().map_err(|e| format!("failed to get cwd: {e}"))?;
        normalize_lexical(&cwd.join(input))
    };

    let filename = abs
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty())
        .ok_or_else(|| format!("target path has no file name: {}", input.display()))?;

    let raw_parent = abs
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));

    // Canonicalize parent if it already exists so `base_dir` matches canonicalized asset checks.
    let base_dir = std::fs::canonicalize(&raw_parent).unwrap_or(raw_parent);
    let file_path = base_dir.join(&filename);
    Ok((file_path, base_dir, filename))
}

fn format_bind_addr(host: &str, port: u16) -> String {
    if matches!(host.parse::<IpAddr>(), Ok(IpAddr::V6(_))) {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

async fn bind_listener_in_range(
    host: &str,
    range: std::ops::RangeInclusive<u16>,
) -> std::io::Result<TcpListener> {
    for port in range {
        match TcpListener::bind(format_bind_addr(host, port)).await {
            Ok(listener) => return Ok(listener),
            Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => continue,
            Err(err) => return Err(err),
        }
    }
    TcpListener::bind(format_bind_addr(host, 0)).await
}

async fn bind_listener(host: &str, explicit_port: Option<u16>) -> std::io::Result<TcpListener> {
    match explicit_port {
        Some(port) => TcpListener::bind(format_bind_addr(host, port)).await,
        None => {
            bind_listener_in_range(host, config::DEFAULT_PORT_START..=config::DEFAULT_PORT_END)
                .await
        }
    }
}

fn format_browser_url(host: &str, port: u16) -> String {
    let display_host = match host {
        "0.0.0.0" | "::" => "127.0.0.1",
        other => other,
    };
    if matches!(display_host.parse::<IpAddr>(), Ok(IpAddr::V6(_))) {
        format!("http://[{display_host}]:{port}")
    } else {
        format!("http://{display_host}:{port}")
    }
}

async fn shutdown_signal(state: AppState, rex_port: Option<u16>) {
    let mut shutdown = state.shutdown_tx.subscribe();
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm =
            signal(SignalKind::terminate()).expect("failed to install SIGTERM handler");
        tokio::select! {
            _ = shutdown.wait_for(|stopped| *stopped) => {
                info!(reason = "browser_closed", "graceful shutdown triggered");
            }
            _ = tokio::signal::ctrl_c() => {
                info!(signal = "SIGINT", "shutdown signal received");
            }
            _ = sigterm.recv() => {
                info!(signal = "SIGTERM", "shutdown signal received");
            }
        }
    }
    #[cfg(not(unix))]
    {
        tokio::select! {
            _ = shutdown.wait_for(|stopped| *stopped) => {
                info!(reason = "browser_closed", "graceful shutdown triggered");
            }
            _ = tokio::signal::ctrl_c() => {
                info!(signal = "SIGINT", "shutdown signal received");
            }
        }
    }

    // Broadcast shutdown to all websocket clients and wait for their plain-text
    // shutdown_ack (or disconnect) while the Rex lookup runs concurrently.
    state.shutdown_tx.send_replace(true);
    let wait_clients = async {
        let timeout =
            Duration::from_millis(server::SHUTDOWN_ACK_TIMEOUT_MS + server::SHUTDOWN_WAIT_EXTRA_MS);
        if !server::wait_for_clients_shutdown(&state, timeout).await {
            warn!(
                active_clients = state.active_ws_clients.load(Ordering::SeqCst),
                timeout_ms = timeout.as_millis(),
                "timed out waiting for clients to acknowledge shutdown"
            );
        }
    };
    let find_rex = async {
        match rex_port {
            Some(port) => {
                let ids = find_rex_forwards(port).await;
                Some((port, ids))
            }
            None => None,
        }
    };
    let (rex, _) = tokio::join!(find_rex, wait_clients);

    // Close Rex forwards only after the shutdown ACK wait has completed, but before
    // `axum::serve` drops the TCP listener so a new `wedit` cannot reclaim the port mid-cleanup.
    if let Some((port, ids)) = rex {
        close_rex_forwards(port, ids).await;
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let cli = Cli::parse();
    init_logging(cli.verbose);

    let file_cfg = match config::load_config(cli.config.as_deref()) {
        Ok(cfg) => cfg,
        Err(err) => {
            error!(error = %err, "failed to load configuration");
            std::process::exit(1);
        }
    };
    let cli_overrides = config::CliOverrides {
        host: cli.host.clone(),
        port: cli.port,
        no_open: cli.no_open,
        rex: cli.rex,
        no_rex: cli.no_rex,
        keep_alive: cli.keep_alive,
        assets_dir: cli.assets_dir.clone(),
        theme: cli.theme.clone(),
    };
    let cfg = match config::merge_config(&cli_overrides, &file_cfg) {
        Ok(resolved) => resolved,
        Err(err) => {
            error!(error = %err, "invalid configuration");
            std::process::exit(1);
        }
    };

    let (file_path, base_dir, filename) = match resolve_target_file(&cli.file) {
        Ok(res) => res,
        Err(err) => {
            error!(error = %err, "invalid target file path");
            std::process::exit(1);
        }
    };

    let initial_version = match read_file_with_mtime(&file_path).await {
        Ok(Some((content, _))) => server::version(&content),
        Ok(None) => "missing".into(),
        Err(err) => {
            error!(path = %file_path.display(), error = %err, "failed to read initial file");
            std::process::exit(1);
        }
    };

    let last_version = Arc::new(RwLock::new(initial_version));
    let (events_tx, _) = broadcast::channel(32);

    let initial_watcher = if base_dir.exists() {
        match spawn_watcher(file_path.clone(), last_version.clone(), events_tx.clone()) {
            Ok(w) => Some(w),
            Err(err) => {
                warn!(dir = %base_dir.display(), error = %err, "failed to start file watcher");
                None
            }
        }
    } else {
        info!(
            dir = %base_dir.display(),
            "parent directory does not exist yet; watcher will start on first save"
        );
        None
    };

    let (shutdown_tx, _) = watch::channel(false);
    let state = AppState {
        session_id: server::new_session_id(),
        file_path: file_path.clone(),
        base_dir,
        filename: filename.clone(),
        saved_changes: Arc::new(AtomicBool::new(false)),
        unconfirmed_close: Arc::new(AtomicBool::new(false)),
        last_version,
        events_tx,
        watcher: Arc::new(Mutex::new(initial_watcher)),
        active_ws_clients: Arc::new(AtomicUsize::new(0)),
        clients_changed: Arc::new(Notify::new()),
        shutdown_tx,
        exit_generation: Arc::new(AtomicU64::new(0)),
        auto_exit_on_close: !cfg.keep_alive,
        auto_save: cfg.auto_save,
        close_grace_ms: cfg.close_grace_ms,
        assets_dir: cfg.assets_dir.clone(),
        font_family: cfg.font_family.clone(),
        font_size: cfg.font_size,
        line_height: cfg.line_height,
        content_width: cfg.content_width,
        text_align: cfg.text_align.clone(),
        theme: cfg.theme.clone(),
        custom_css: cfg.custom_css.clone(),
    };

    let listener = match bind_listener(&cfg.host, cfg.port).await {
        Ok(l) => l,
        Err(err) => {
            error!(host = %cfg.host, port = ?cfg.port, error = %err, "failed to bind TCP listener");
            std::process::exit(1);
        }
    };

    let local_addr = match listener.local_addr() {
        Ok(addr) => addr,
        Err(err) => {
            error!(error = %err, "failed to inspect local listener address");
            std::process::exit(1);
        }
    };
    let actual_port = local_addr.port();
    let url = format_browser_url(&cfg.host, actual_port);

    let use_rex = resolve_rex_mode(cfg.rex);

    let remote = !use_rex && network::remote_session();
    let mut extra = None;
    if !use_rex && cli.host.is_none() && file_cfg.host.is_none() {
        let (tailscale, lan) = network::access(&file_cfg, remote);
        if let Some((label, ip)) = network::candidate(tailscale, lan).await {
            let bound = match TcpListener::bind((ip, actual_port)).await {
                Err(e)
                    if cfg.port.unwrap_or(0) == 0 && e.kind() == std::io::ErrorKind::AddrInUse =>
                {
                    bind_listener(&ip.to_string(), None).await
                }
                result => result,
            };
            match bound {
                Ok(socket) => extra = Some((label, socket)),
                Err(err) => {
                    warn!(%ip, port = actual_port, error = %err, "network listener unavailable")
                }
            }
        }
    }

    println!("{filename}  →  {url}");
    if let Some((label, socket)) = &extra {
        let addr = socket.local_addr().expect("bound network listener");
        println!("{label}  →  http://{addr}");
        info!(%label, bind = %addr, "network listener ready");
    }
    let opened_rex_port = if cfg.open && !remote {
        open_browser(&url, actual_port, use_rex)
    } else {
        None
    };

    info!(
        url = %url,
        bind = %local_addr,
        file = %file_path.display(),
        "server started"
    );

    let saved_changes = state.saved_changes.clone();
    let unconfirmed_close = state.unconfirmed_close.clone();
    let active_clients = state.active_ws_clients.clone();
    let app = router(state.clone());
    let mut shutdown = state.shutdown_tx.subscribe();
    let network_app = app.clone();
    let network_server = async move {
        if let Some((_, socket)) = extra {
            axum::serve(socket, network_app)
                .with_graceful_shutdown(async move {
                    let _ = shutdown.wait_for(|stopped| *stopped).await;
                })
                .await?;
        }
        Ok::<_, std::io::Error>(())
    };
    let local_server =
        axum::serve(listener, app).with_graceful_shutdown(shutdown_signal(state, opened_rex_port));
    if let Err(err) = tokio::try_join!(
        std::future::IntoFuture::into_future(local_server),
        network_server
    ) {
        error!(error = %err, "HTTP server exited with error");
    }

    info!(file = %file_path.display(), "shutdown complete");
    if saved_changes.load(Ordering::Relaxed)
        && !unconfirmed_close.load(Ordering::SeqCst)
        && active_clients.load(Ordering::SeqCst) == 0
    {
        println!("Saved {filename}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bind_listener_in_range_skips_occupied_port_and_falls_back_to_ephemeral() {
        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let occupied_port = probe.local_addr().unwrap().port();

        // When the entire range is occupied, falls back to an ephemeral port.
        let fallback = bind_listener_in_range("127.0.0.1", occupied_port..=occupied_port)
            .await
            .unwrap();
        assert_ne!(fallback.local_addr().unwrap().port(), occupied_port);
        drop(fallback);

        // When the first port in range is occupied, skips to a free port in range (or ephemeral).
        if occupied_port < u16::MAX {
            let next = bind_listener_in_range("127.0.0.1", occupied_port..=(occupied_port + 1))
                .await
                .unwrap();
            assert_ne!(next.local_addr().unwrap().port(), occupied_port);
        }
        drop(probe);
    }

    #[tokio::test]
    async fn bind_listener_explicit_port_zero_binds_ephemeral() {
        let listener = bind_listener("127.0.0.1", Some(0)).await.unwrap();
        assert!(listener.local_addr().unwrap().port() > 0);
    }

    #[tokio::test]
    async fn shutdown_signal_broadcasts_then_waits_for_clients() {
        let tmp = tempfile::tempdir().unwrap();
        let (_, state) = server::tests::spawn_test_server(tmp.path().join("note.md")).await;
        state.active_ws_clients.store(1, Ordering::SeqCst);
        // The exit signal may arrive before the shutdown future is polled.
        state.shutdown_tx.send_replace(true);
        let task = tokio::spawn(shutdown_signal(state.clone(), None));
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !task.is_finished(),
            "shutdown must wait for active websocket clients to ack or disconnect"
        );

        state.active_ws_clients.store(0, Ordering::SeqCst);
        state.clients_changed.notify_waiters();
        tokio::time::timeout(Duration::from_millis(500), task)
            .await
            .unwrap()
            .unwrap();
    }
}
