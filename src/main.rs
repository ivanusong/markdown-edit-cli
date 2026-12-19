mod access;
mod assets;
mod config;
mod network;
mod opener;
mod picker;
mod relay;
mod server;
mod tunnel;
mod watcher;

use std::io::{IsTerminal, Write};
use std::net::IpAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use clap::Parser;
use serde::Serialize;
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

#[derive(clap::Subcommand, Debug)]
enum Command {
    /// Run the public sharing relay
    Relay(relay::Args),
}

#[derive(Parser, Debug)]
#[command(args_conflicts_with_subcommands = true, disable_help_subcommand = true)]
#[command(name = "wedit", version = VERSION, about = "Live web editor for Markdown, code and configuration files")]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,

    /// UTF-8 text file to edit or directory to browse interactively
    #[arg(default_value = ".")]
    file: PathBuf,

    /// Edit the wedit configuration file (creates a commented template if missing)
    #[arg(long, conflicts_with = "file")]
    config: bool,

    #[command(flatten)]
    options: config::CliOverrides,

    /// Output JSONL events (ready only with --detach, otherwise ready/saved/done)
    #[arg(long)]
    json: bool,

    /// Start in the background and return once the server is ready
    #[arg(short, long)]
    detach: bool,

    /// Seconds to wait for the first editor connection (default 600 with --detach, unlimited in foreground, 0 disables)
    #[arg(
        long,
        value_name = "SECONDS",
        hide_default_value = true,
        default_value_t = 0,
        default_value_if("detach", "true", "600")
    )]
    timeout: u64,

    /// Show verbose logs for debugging
    #[arg(short, long)]
    verbose: bool,

    #[arg(long, hide = true)]
    detach_child: bool,

    #[arg(long, hide = true, requires = "detach_child")]
    picked_file: Option<PathBuf>,
}

fn fail_startup(detached: bool, message: &str) -> ! {
    if detached {
        println!("{message}");
    }
    std::process::exit(1);
}

fn launch_detached(picked: Option<&Path>) -> std::io::Result<()> {
    use std::io::{self, BufRead};
    use std::process::{Command, Stdio};

    let mut cmd = Command::new(std::env::current_exe()?);
    if let Some(path) = picked {
        cmd.arg("--picked-file").arg(path);
    }
    cmd.arg("--detach-child")
        .args(std::env::args_os().skip(1))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }

    let mut child = cmd.spawn()?;
    let mut pipe = io::BufReader::new(child.stdout.take().expect("piped stdout"));
    // A NUL terminates the complete startup output, including any extra URLs.
    // EOF before the marker means startup failed and the pipe contains the error.
    let mut output = Vec::new();
    if let Err(err) = pipe.read_until(0, &mut output) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(err);
    }
    if output.last() != Some(&0) {
        let status = child.wait()?;
        // Forward structured startup errors intact on stderr.
        if let Ok(event) = serde_json::from_slice::<serde_json::Value>(&output) {
            eprintln!("{event}");
            std::process::exit(1);
        }
        return Err(io::Error::other(format!(
            "background server exited ({status}): {}",
            String::from_utf8_lossy(&output).trim()
        )));
    }
    output.pop();
    let mut stdout = io::stdout().lock();
    if let Err(err) = stdout.write_all(&output).and_then(|_| stdout.flush()) {
        // The caller never received a usable launch result and may retry.
        let _ = child.kill();
        let _ = child.wait();
        return Err(err);
    }
    Ok(())
}

#[derive(Serialize)]
struct ReadyEvent<'a> {
    event: &'static str,
    pid: u32,
    file: &'a str,
    url: &'a str,
    local_url: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    network_url: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    relay_url: Option<&'a str>,
}

#[derive(Serialize)]
pub(crate) struct SavedEvent<'a> {
    pub(crate) event: &'static str,
    pub(crate) file: &'a str,
    pub(crate) version: &'a str,
    pub(crate) bytes: usize,
    pub(crate) mtime_ms: u64,
    pub(crate) manual: bool,
}

#[derive(Serialize)]
struct DoneEvent<'a> {
    event: &'static str,
    file: &'a str,
    saved: bool,
    reason: &'static str,
}

pub(crate) fn emit_json_line<T: Serialize>(value: &T) {
    if let Ok(line) = serde_json::to_string(value) {
        let mut stdout = std::io::stdout().lock();
        let _ = writeln!(stdout, "{line}");
        let _ = stdout.flush();
    }
}

fn init_logging(verbose: bool) {
    use tracing_subscriber::{filter::Targets, prelude::*};

    let default_level = if verbose { "debug" } else { "warn" };
    // Use Targets instead of EnvFilter to avoid pulling in regex-automata (~420 KiB) for unused regex field filtering.
    let filter: Targets = std::env::var("RUST_LOG")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| default_level.parse().expect("valid default log level"));
    let layer = tracing_subscriber::fmt::layer()
        .compact()
        .with_target(false)
        .without_time()
        .with_writer(std::io::stderr);
    tracing_subscriber::registry()
        .with(filter)
        .with(layer)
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

#[cfg(unix)]
async fn shutdown_signal(
    state: AppState,
    rex_port: Option<u16>,
    shutdown_reason: Arc<Mutex<&'static str>>,
    mut sigterm: tokio::signal::unix::Signal,
) {
    let mut shutdown = state.shutdown_tx.subscribe();
    let reason = tokio::select! {
        _ = shutdown.wait_for(|stopped| *stopped) => {
            let reason = state
                .exit_reason
                .lock()
                .ok()
                .and_then(|slot| *slot)
                .unwrap_or("closed");
            info!(reason, "graceful shutdown triggered");
            reason
        }
        _ = tokio::signal::ctrl_c() => {
            info!(signal = "SIGINT", "shutdown signal received");
            "signal"
        }
        _ = sigterm.recv() => {
            info!(signal = "SIGTERM", "shutdown signal received");
            "signal"
        }
    };
    finish_shutdown(state, rex_port, shutdown_reason, reason).await;
}

#[cfg(not(unix))]
async fn shutdown_signal(
    state: AppState,
    rex_port: Option<u16>,
    shutdown_reason: Arc<Mutex<&'static str>>,
) {
    let mut shutdown = state.shutdown_tx.subscribe();
    let reason = tokio::select! {
        _ = shutdown.wait_for(|stopped| *stopped) => {
            let reason = state
                .exit_reason
                .lock()
                .ok()
                .and_then(|slot| *slot)
                .unwrap_or("closed");
            info!(reason, "graceful shutdown triggered");
            reason
        }
        _ = tokio::signal::ctrl_c() => {
            info!(signal = "SIGINT", "shutdown signal received");
            "signal"
        }
    };
    finish_shutdown(state, rex_port, shutdown_reason, reason).await;
}

async fn finish_shutdown(
    state: AppState,
    rex_port: Option<u16>,
    shutdown_reason: Arc<Mutex<&'static str>>,
    reason: &'static str,
) {
    if let Ok(mut slot) = shutdown_reason.lock() {
        *slot = reason;
    }

    if reason == "signal" {
        state.auto_exit_triggered.store(false, Ordering::SeqCst);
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
    if let Some(Command::Relay(args)) = cli.command {
        if let Err(err) = relay::run(args).await {
            eprintln!(
                "{}",
                serde_json::json!({"event":"relay_error","error":err.to_string()})
            );
            std::process::exit(1);
        }
        return;
    }
    let detach_child = cli.detach_child;
    // The child replays the original arguments with stdin disconnected.
    let picked = if detach_child {
        cli.picked_file
    } else if !cli.config && cli.file.is_dir() {
        if !std::io::stdin().is_terminal() || !std::io::stderr().is_terminal() {
            eprintln!("Directory selection requires an interactive terminal. Specify a file path.");
            std::process::exit(1);
        }
        match picker::pick(&cli.file) {
            Ok(Some(path)) => Some(path),
            Ok(None) => return,
            Err(err) => {
                eprintln!("Failed to select a file: {err}");
                std::process::exit(1);
            }
        }
    } else {
        None
    };
    if cli.detach && !detach_child {
        if let Err(err) = launch_detached(picked.as_deref()) {
            eprintln!("Failed to start wedit: {err}");
            std::process::exit(1);
        }
        return;
    }
    #[cfg(unix)]
    if detach_child {
        if let Err(err) = rustix::process::setsid() {
            fail_startup(true, &format!("failed to detach from terminal: {err}"));
        }
    }
    init_logging(cli.verbose);

    let target_input = if cli.config {
        let path = match config::resolve_config_path() {
            Ok(p) => p,
            Err(err) => {
                error!(error = %err, "failed to resolve config path");
                fail_startup(detach_child, &err);
            }
        };
        match config::ensure_config_file(&path) {
            Ok(true) => info!(path = %path.display(), "created template configuration file"),
            Ok(false) => {}
            Err(err) => {
                error!(path = %path.display(), error = %err, "failed to initialize configuration file");
                fail_startup(detach_child, &err);
            }
        }
        path
    } else {
        picked.unwrap_or(cli.file)
    };

    // When editing the config file itself (`--config`), fall back to defaults if the
    // existing file is broken so the user can still open and fix it in wedit.
    // A broken config must not silently send a share to the default relay.
    let repair_config = cli.config && !cli.options.share && cli.options.relay.is_none();
    let file_cfg = match config::load_config() {
        Ok(cfg) => cfg,
        Err(err) if repair_config => {
            warn!(error = %err, "existing configuration failed to load; falling back to defaults while editing config");
            config::FileConfig::default()
        }
        Err(err) => {
            error!(error = %err, "failed to load configuration");
            fail_startup(
                detach_child,
                &format!("failed to load configuration: {err}"),
            );
        }
    };
    let cfg = match config::merge_config(&cli.options, &file_cfg) {
        Ok(resolved) => resolved,
        Err(err) if repair_config => {
            warn!(error = %err, "existing configuration is invalid; falling back to defaults while editing config");
            match config::merge_config(&cli.options, &config::FileConfig::default()) {
                Ok(resolved) => resolved,
                Err(default_err) => {
                    error!(error = %default_err, "invalid configuration");
                    fail_startup(detach_child, &format!("invalid configuration: {default_err}"));
                }
            }
        }
        Err(err) => {
            error!(error = %err, "invalid configuration");
            fail_startup(detach_child, &format!("invalid configuration: {err}"));
        }
    };

    let (file_path, base_dir, filename) = match resolve_target_file(&target_input) {
        Ok(res) => res,
        Err(err) => {
            error!(error = %err, "invalid target file path");
            fail_startup(detach_child, &format!("invalid target file path: {err}"));
        }
    };

    let initial_version = match read_file_with_mtime(&file_path).await {
        Ok(Some((content, _))) => server::version(&content),
        Ok(None) => "missing".into(),
        Err(err) => {
            error!(path = %file_path.display(), error = %err, "failed to read initial file");
            fail_startup(
                detach_child,
                &format!("failed to read initial file {}: {err}", file_path.display()),
            );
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
        uploads: Default::default(),
        access_key: access::base36::<10>(),
        asset_key: access::token::<16>(),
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
        first_connection: Arc::new(Notify::new()),
        shutdown_tx,
        exit_generation: Arc::new(AtomicU64::new(0)),
        exit_pending: Arc::new(AtomicBool::new(false)),
        auto_exit_triggered: Arc::new(AtomicBool::new(false)),
        exit_reason: Arc::new(Mutex::new(None)),
        pending_nav_at: Arc::new(Mutex::new(None)),
        auto_save: cfg.auto_save,
        json_events: cli.json && !detach_child,
        // A relayed WS ping only measures the loopback hop.
        close_grace_ms: cfg
            .close_grace_ms
            .or_else(|| cfg.share.as_ref().map(|_| 1500)),
        sharing: cfg.share.is_some(),
        assets_dir: cfg.assets_dir.clone(),
        font_family: cfg.font_family.clone(),
        font_size: cfg.font_size,
        line_height: cfg.line_height,
        content_width: cfg.content_width,
        text_align: cfg.text_align.clone(),
        custom_css: cfg.custom_css.clone(),
    };

    let listener = match bind_listener(&cfg.host, cfg.port).await {
        Ok(l) => l,
        Err(err) => {
            error!(host = %cfg.host, port = ?cfg.port, error = %err, "failed to bind TCP listener");
            fail_startup(
                detach_child,
                &format!("failed to bind TCP listener on {}: {err}", cfg.host),
            );
        }
    };

    let local_addr = match listener.local_addr() {
        Ok(addr) => addr,
        Err(err) => {
            error!(error = %err, "failed to inspect local listener address");
            fail_startup(
                detach_child,
                &format!("failed to inspect local listener address: {err}"),
            );
        }
    };
    let actual_port = local_addr.port();
    let key = &state.access_key;
    let url = format!("{}/#{key}", format_browser_url(&cfg.host, actual_port));

    let sharing = cfg.share.is_some();
    let (relay_url, tunnel) = if let Some(relays) = &cfg.share {
        match tunnel::connect_first(relays, local_addr).await {
            Ok((link, tunnel)) => (Some(format!("{link}#{key}")), Some(tunnel)),
            Err(err) => {
                let mut message = format!("relay startup failed: {err}");
                let official = config::DEFAULT_RELAY;
                let custom = !relays.iter().any(|relay| {
                    relay.base.trim_end_matches('/').eq_ignore_ascii_case(official)
                });
                if custom {
                    message.push_str(&format!(
                        ". To retry via the official relay (can read content, 1-hour limit), \
                         use --relay {official} without --relay-token"
                    ));
                }
                if cli.json {
                    let mut event = serde_json::json!({"event": "relay_error", "error": message});
                    if custom {
                        event["official_relay"] = official.into();
                    }
                    message = event.to_string();
                }
                if !detach_child {
                    eprintln!("{message}");
                }
                fail_startup(detach_child, &message);
            }
        }
    } else {
        (None, None)
    };

    let use_rex = !sharing && cfg.open && resolve_rex_mode(cfg.rex);

    let remote = !use_rex && network::remote_session();
    let mut extra = None;
    if !sharing && !use_rex && cli.options.host.is_none() && file_cfg.host.is_none() {
        let (tailscale, lan) = network::access(&file_cfg, remote, !cfg.open);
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

    let network_info = extra.as_ref().map(|(label, socket)| {
        let addr = socket.local_addr().expect("bound network listener");
        (*label, format!("http://{addr}/#{key}"))
    });
    if let Some((label, _)) = &network_info {
        info!(%label, "network listener ready");
    }

    // Install SIGTERM handler before emitting the ready line so immediate signals after ready
    // still go through graceful shutdown and emit the `done` event.
    #[cfg(unix)]
    let sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .expect("failed to install SIGTERM handler");

    let show_hint = !cli.json && !detach_child;
    let inline_hint = show_hint && std::io::stdout().is_terminal();
    let file_display = file_path.display().to_string();
    if cli.json {
        let network_url = network_info.as_ref().map(|(_, u)| u.as_str());
        emit_json_line(&ReadyEvent {
            event: "ready",
            pid: std::process::id(),
            file: &file_display,
            url: relay_url.as_deref().or(network_url).unwrap_or(&url),
            relay_url: relay_url.as_deref(),
            local_url: &url,
            network_url,
        });
    } else {
        println!("{filename}  →  {url}");
        if let Some(link) = &relay_url {
            println!("Share  →  {link}");
        }
        if let Some((label, network_url)) = &network_info {
            println!("{label}  →  {network_url}");
            if *label == "Network" {
                let warning = "LAN HTTP is unencrypted. Use SSH or Tailscale for private files.";
                if detach_child {
                    println!("{warning}");
                } else {
                    eprintln!("{warning}");
                }
            }
        }
        if show_hint {
            let waiting = "Waiting for browser connection. Open or share the link above.";
            if inline_hint {
                print!("{waiting}");
            } else {
                println!("{waiting}");
            }
        }
        let _ = std::io::stdout().flush();
    }
    if detach_child
        && std::io::stdout()
            .write_all(&[0])
            .and_then(|_| std::io::stdout().flush())
            .is_err()
    {
        return;
    }
    if show_hint || cli.timeout > 0 {
        let state = state.clone();
        tokio::spawn(async move {
            // The startup timeout and the hint share one Notify permit.
            let connected = if cli.timeout > 0 {
                server::wait_for_first_connection(state, Duration::from_secs(cli.timeout)).await
            } else {
                state.first_connection.notified().await;
                true
            };
            if connected && show_hint {
                let message = "Editor connected. Close the tab when done to exit.";
                if inline_hint {
                    print!("\r{message}\x1b[K");
                    let _ = std::io::stdout().flush();
                } else {
                    println!("{message}");
                }
            }
        });
    }
    let opened_rex_port = if cfg.open {
        open_browser(&url, actual_port, use_rex, remote)
    } else {
        None
    };

    info!(
        bind = %local_addr,
        file = %file_display,
        "server started"
    );

    let saved_changes = state.saved_changes.clone();
    let unconfirmed_close = state.unconfirmed_close.clone();
    let active_clients = state.active_ws_clients.clone();
    let shutdown_reason = Arc::new(Mutex::new("signal"));
    // Keep the tunnel alive until the editor has completed its shutdown ACK.
    let (stop, stopped) = watch::channel(false);
    let mut draining = stopped.clone();
    let relay_task = tunnel.map(|tunnel| {
        let state = state.clone();
        tokio::spawn(async move {
            if let Err(err) = tunnel.run(stopped).await {
                error!(error = %err, "relay disconnected");
                if let Ok(mut reason) = state.exit_reason.lock() {
                    reason.get_or_insert("disconnected");
                }
                state.shutdown_tx.send_replace(true);
            }
        })
    });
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
    #[cfg(unix)]
    let shutdown_fut = shutdown_signal(state, opened_rex_port, shutdown_reason.clone(), sigterm);
    #[cfg(not(unix))]
    let shutdown_fut = shutdown_signal(state, opened_rex_port, shutdown_reason.clone());
    let local_server = axum::serve(listener, app).with_graceful_shutdown(async move {
        shutdown_fut.await;
        stop.send_replace(true);
    });
    let serve = async {
        let local = std::future::IntoFuture::into_future(local_server);
        if let Err(err) = tokio::try_join!(local, network_server) {
            error!(error = %err, "HTTP server exited with error");
        }
        if let Some(task) = relay_task {
            let _ = task.await;
        }
    };
    // Start the deadline after WS acknowledgements, even if an HTTP body never finishes.
    let deadline = async {
        let _ = draining.changed().await;
        tokio::time::sleep(Duration::from_secs(2)).await;
    };
    tokio::select! {
        _ = serve => {},
        _ = deadline, if sharing => warn!("abandoning unfinished relay requests"),
    }
    if inline_hint {
        println!();
    }
    info!(file = %file_display, "shutdown complete");
    if detach_child {
        return;
    }
    let saved = saved_changes.load(Ordering::Relaxed)
        && !unconfirmed_close.load(Ordering::SeqCst)
        && active_clients.load(Ordering::SeqCst) == 0;
    if cli.json {
        let reason = shutdown_reason
            .lock()
            .map(|guard| *guard)
            .unwrap_or("signal");
        emit_json_line(&DoneEvent {
            event: "done",
            file: &file_display,
            saved,
            reason,
        });
    } else if saved {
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
        let reason = Arc::new(Mutex::new("signal"));
        #[cfg(unix)]
        let task = {
            let sigterm =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap();
            tokio::spawn(shutdown_signal(
                state.clone(),
                None,
                reason.clone(),
                sigterm,
            ))
        };
        #[cfg(not(unix))]
        let task = tokio::spawn(shutdown_signal(state.clone(), None, reason.clone()));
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
        assert_eq!(*reason.lock().unwrap(), "closed");
    }

    #[test]
    fn cli_parses_streamlined_flags() {
        let cli = Cli::try_parse_from([
            "wedit",
            ".env",
            "--no-open",
            "--json",
            "-p",
            "8080",
            "--host",
            "127.0.0.1",
            "-v",
        ])
        .unwrap();
        assert_eq!(cli.file, Path::new(".env"));
        assert!(cli.options.no_open);
        assert!(cli.json);
        assert!(!cli.detach);
        assert_eq!(cli.options.port, Some(8080));
        assert_eq!(cli.options.host.as_deref(), Some("127.0.0.1"));
        assert!(cli.verbose);

        let detached = Cli::try_parse_from(["wedit", "notes.md", "-d"]).unwrap();
        assert!(detached.detach);
        assert_eq!(cli.timeout, 0);
        assert_eq!(detached.timeout, 600);
        for seconds in ["0", "30"] {
            let cli =
                Cli::try_parse_from(["wedit", "notes.md", "-d", "--timeout", seconds]).unwrap();
            assert_eq!(cli.timeout.to_string(), seconds);
        }

        // `--config` edits the config file directly and conflicts with a positional file path.
        let edit_cfg = Cli::try_parse_from(["wedit", "--config", "--no-open", "-d"]).unwrap();
        assert!(edit_cfg.config);
        assert!(edit_cfg.options.no_open);
        assert!(edit_cfg.detach);
        assert!(Cli::try_parse_from(["wedit", "README.md", "--config"]).is_err());
        for args in [vec!["wedit"], vec!["wedit", "-d"], vec!["wedit", "."]] {
            assert_eq!(Cli::try_parse_from(args).unwrap().file, Path::new("."));
        }

        // Removed flags should be rejected.
        for removed in [
            "--assets-dir",
            "--theme",
            "--rex",
            "--no-rex",
            "--keep-alive",
        ] {
            assert!(
                Cli::try_parse_from(["wedit", "README.md", removed]).is_err(),
                "expected removed flag {removed} to be rejected"
            );
        }
    }

    #[test]
    fn json_events_serialize_expected_fields() {
        let ready: serde_json::Value = serde_json::to_value(ReadyEvent {
            event: "ready",
            pid: 42,
            file: "/tmp/.env",
            url: "http://100.64.0.1:4101",
            local_url: "http://127.0.0.1:4101",
            relay_url: None,
            network_url: Some("http://100.64.0.1:4101"),
        })
        .unwrap();
        assert_eq!(ready["event"], "ready");
        assert_eq!(ready["pid"], 42);
        assert_eq!(ready["url"], "http://100.64.0.1:4101");
        assert_eq!(ready["local_url"], "http://127.0.0.1:4101");
        assert_eq!(ready["network_url"], "http://100.64.0.1:4101");

        let ready_local: serde_json::Value = serde_json::to_value(ReadyEvent {
            event: "ready",
            pid: 42,
            file: "/tmp/.env",
            url: "http://127.0.0.1:4101",
            local_url: "http://127.0.0.1:4101",
            relay_url: None,
            network_url: None,
        })
        .unwrap();
        assert!(ready_local.get("network_url").is_none());

        let saved_ev: serde_json::Value = serde_json::to_value(SavedEvent {
            event: "saved",
            file: "/tmp/.env",
            version: "0123456789abcdef",
            bytes: 42,
            mtime_ms: 1700000000000,
            manual: true,
        })
        .unwrap();
        assert_eq!(saved_ev["event"], "saved");
        assert_eq!(saved_ev["file"], "/tmp/.env");
        assert_eq!(saved_ev["version"], "0123456789abcdef");
        assert_eq!(saved_ev["bytes"], 42);
        assert_eq!(saved_ev["mtime_ms"], 1700000000000u64);
        assert_eq!(saved_ev["manual"], true);

        let done: serde_json::Value = serde_json::to_value(DoneEvent {
            event: "done",
            file: "/tmp/.env",
            saved: true,
            reason: "closed",
        })
        .unwrap();
        assert_eq!(done["event"], "done");
        assert_eq!(done["saved"], true);
        assert_eq!(done["reason"], "closed");
    }
}
