use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::opener::RexMode;

pub const DEFAULT_HOST: &str = "127.0.0.1";
pub const DEFAULT_PORT_START: u16 = 4101;
pub const DEFAULT_PORT_END: u16 = 4199;
pub const DEFAULT_RELAY: &str = "https://relay.wedit.app";
/// Fixed fallback used when `close_grace_ms` is unset and no ping/pong RTT sample exists yet.
pub const DEFAULT_CLOSE_GRACE_MS: u64 = 500;

/// Commented starter template written when `wedit --config` creates a new config file.
pub const CONFIG_TEMPLATE: &str = r#"# wedit configuration file
# Uncomment and edit the options you want to customize.
# Precedence: CLI flags > this file > built-in defaults.

# Typography & layout
# font_family = '"Inter", system-ui, sans-serif'
# font_size = 16
# line_height = 1.65
# content_width = 760
# text_align = "left"          # "left" (default) or "justify"
# custom_css = "~/.config/wedit/custom.css"

# File & image uploads (empty = same directory as the Markdown file)
# assets_dir = ""

# Behavior
# host = "127.0.0.1"           # set explicitly to override automatic remote listening
# tailscale = "auto"           # "auto" | "off" | "on" ("on" also tries Tailscale on desktop)
# lan = true                   # false disables the LAN fallback
# port = 4101                  # omit to auto-pick first available in 4101-4199 (0 for random)
# open = true                  # false prints the URL without opening a browser
# rex = "auto"                 # "auto" | "on" | "off"
# auto_save = "md"             # "off" | "md" (default, both views) | "all"
# close_grace_ms = 500         # adaptive by default; uncomment for a fixed delay in ms

# Trusted relays for --share, in priority order. Keep these tables last.
# The next relay starts after 300 ms or on failure. First handshake wins.
# [[relays]]
#   url = "https://a.example.com"
#   token = "replace-with-server-token"
# [[relays]]
#   url = "https://b.example.com"
"#;

#[derive(Debug, Default, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum TailscaleMode {
    #[default]
    Auto,
    On,
    Off,
}

#[derive(Debug, Default, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AutoSaveMode {
    Off,
    #[default]
    #[serde(rename = "md", alias = "markdown")]
    Markdown,
    All,
}

#[derive(Debug, Default, Clone, Deserialize, PartialEq)]
#[serde(default)]
pub struct FileConfig {
    pub relay: Option<String>,
    pub relay_token: Option<String>,
    pub relays: Option<Vec<ShareConfig>>,
    pub tailscale: TailscaleMode,
    pub auto_save: AutoSaveMode,
    pub lan: Option<bool>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub open: Option<bool>,
    pub rex: Option<String>,
    pub assets_dir: Option<String>,
    pub font_family: Option<String>,
    pub font_size: Option<u16>,
    pub line_height: Option<f32>,
    pub content_width: Option<u16>,
    pub text_align: Option<String>,
    pub custom_css: Option<String>,
    pub close_grace_ms: Option<u64>,
}

#[derive(clap::Args, Debug, Default)]
pub struct CliOverrides {
    /// Do not automatically open the browser; only print the URL
    #[arg(long)]
    pub no_open: bool,

    /// Port to listen on (defaults to first available in 4101-4199; 0 for system-assigned free port)
    #[arg(short, long)]
    pub port: Option<u16>,

    /// Bind only this host, disabling automatic Tailscale/LAN access
    #[arg(long)]
    pub host: Option<String>,

    /// Share through https://relay.wedit.app, or the relay configured in config.toml
    #[arg(long)]
    pub share: bool,

    /// Share through this HTTP(S) relay
    #[arg(long, value_name = "URL")]
    pub relay: Option<String>,

    /// Bearer token for the relay handshake
    #[arg(long)]
    pub relay_token: Option<String>,
}

/// Explicit outbound sharing target (only enabled by `--share` / `--relay`).
/// Also deserializes config entries from `[[relays]]` (`url`, `token`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ShareConfig {
    #[serde(rename = "url")]
    pub base: String,
    pub token: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedConfig {
    pub host: String,
    pub auto_save: AutoSaveMode,
    pub port: Option<u16>,
    pub open: bool,
    pub rex: RexMode,
    pub assets_dir: String,
    pub font_family: Option<String>,
    pub font_size: Option<u16>,
    pub line_height: Option<f32>,
    pub content_width: Option<u16>,
    pub text_align: Option<String>,
    pub custom_css: Option<PathBuf>,
    /// `None` means use adaptive pagehide grace based on measured WebSocket RTT.
    pub close_grace_ms: Option<u64>,
    pub share: Option<Vec<ShareConfig>>,
}

pub fn default_config_path() -> Option<PathBuf> {
    let xdg = std::env::var_os("XDG_CONFIG_HOME");
    let home = std::env::var_os("HOME");
    default_config_path_with(xdg.as_deref(), home.as_deref())
}

pub fn default_config_path_with(xdg: Option<&OsStr>, home: Option<&OsStr>) -> Option<PathBuf> {
    if let Some(dir) = xdg.filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir).join("wedit").join("config.toml"));
    }
    home.filter(|v| !v.is_empty()).map(|dir| {
        PathBuf::from(dir)
            .join(".config")
            .join("wedit")
            .join("config.toml")
    })
}

pub fn resolve_config_path() -> Result<PathBuf, String> {
    let env_path = std::env::var_os("WEDIT_CONFIG");
    resolve_config_path_with(env_path.as_deref(), default_config_path())
}

pub fn resolve_config_path_with(
    explicit_env: Option<&OsStr>,
    default_path: Option<PathBuf>,
) -> Result<PathBuf, String> {
    if let Some(p) = explicit_env.filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(p));
    }
    default_path.ok_or_else(|| {
        "cannot determine config path: set WEDIT_CONFIG, XDG_CONFIG_HOME, or HOME".to_string()
    })
}

/// Ensures the config file exists at `path`, creating parent directories and writing
/// `CONFIG_TEMPLATE` atomically when missing. Never overwrites an existing file.
/// Returns `Ok(true)` if a new template was created, `Ok(false)` if it already existed.
pub fn ensure_config_file(path: &Path) -> Result<bool, String> {
    use std::io::Write;

    if path.exists() {
        return Ok(false);
    }
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(|err| {
            format!(
                "failed to create config directory {}: {err}",
                parent.display()
            )
        })?;
    }
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
    {
        Ok(mut file) => {
            file.write_all(CONFIG_TEMPLATE.as_bytes()).map_err(|err| {
                format!(
                    "failed to write template config file {}: {err}",
                    path.display()
                )
            })?;
            Ok(true)
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(err) => Err(format!(
            "failed to create config file {}: {err}",
            path.display()
        )),
    }
}

pub fn load_config() -> Result<FileConfig, String> {
    let env_path = std::env::var_os("WEDIT_CONFIG")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    load_config_with_default(env_path.as_deref(), default_config_path().as_deref())
}

pub fn load_config_with_default(
    explicit_path: Option<&Path>,
    default_path: Option<&Path>,
) -> Result<FileConfig, String> {
    let (path, required) = match explicit_path {
        Some(p) => (p, true),
        None => match default_path {
            Some(p) => (p, false),
            None => return Ok(FileConfig::default()),
        },
    };

    let raw = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound && !required => {
            return Ok(FileConfig::default());
        }
        Err(err) => {
            return Err(format!(
                "failed to read config file {}: {err}",
                path.display()
            ));
        }
    };

    toml::from_str::<FileConfig>(&raw)
        .map_err(|err| format!("failed to parse config file {}: {err}", path.display()))
}

pub fn normalize_assets_dir(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }

    let path = Path::new(trimmed);
    if path.is_absolute() {
        return Err(format!(
            "assets_dir must be a relative path within the document directory: {trimmed:?}"
        ));
    }

    let mut parts = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => parts.push(seg.to_string_lossy().into_owned()),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "assets_dir must not contain '..' or root components: {trimmed:?}"
                ));
            }
        }
    }

    Ok(parts.join("/"))
}

fn expand_tilde(raw: &str) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(raw)
}

pub fn merge_config(cli: &CliOverrides, file: &FileConfig) -> Result<ResolvedConfig, String> {
    let sharing = cli.share || cli.relay.is_some();
    // Sharing never falls back to a LAN/Tailscale host from the config file.
    let host = cli
        .host
        .as_ref()
        .or(file.host.as_ref().filter(|_| !sharing))
        .cloned()
        .unwrap_or_else(|| DEFAULT_HOST.to_owned());

    let port = cli.port.or(file.port);

    let open = if cli.no_open {
        false
    } else {
        file.open.unwrap_or(true)
    };

    let rex = match file.rex.as_deref() {
        None | Some("auto") => RexMode::Auto,
        Some("on") => RexMode::ForceOn,
        Some("off") => RexMode::ForceOff,
        Some(other) => {
            return Err(format!(
                "invalid `rex` mode {other:?} in config (expected \"auto\", \"on\", or \"off\")"
            ));
        }
    };

    let raw_assets_dir = file.assets_dir.as_deref().unwrap_or("");
    let assets_dir = normalize_assets_dir(raw_assets_dir)?;

    let font_family = file
        .font_family
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let text_align = match file.text_align.as_deref().map(str::trim) {
        None | Some("") => None,
        Some("left") => Some("left".to_string()),
        Some("justify") => Some("justify".to_string()),
        Some(other) => {
            return Err(format!(
                "invalid `text_align` {other:?} in config (expected \"left\" or \"justify\")"
            ));
        }
    };

    let custom_css = file
        .custom_css
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(expand_tilde);

    let close_grace_ms = file.close_grace_ms;

    if file.relays.is_some() && (file.relay.is_some() || file.relay_token.is_some()) {
        return Err(
            "config cannot mix `relay`/`relay_token` with `[[relays]]`; use one form".to_string(),
        );
    }

    let share = if sharing {
        let mut relays = file.relays.clone().unwrap_or_else(|| {
            vec![ShareConfig {
                base: file
                    .relay
                    .clone()
                    .unwrap_or_else(|| DEFAULT_RELAY.to_owned()),
                token: file.relay.as_ref().and(file.relay_token.clone()),
            }]
        });
        if let Some(base) = &cli.relay {
            // Never forward a saved token to a different address.
            let token = relays
                .iter()
                .find(|r| &r.base == base)
                .and_then(|r| r.token.clone());
            relays = vec![ShareConfig {
                base: base.clone(),
                token,
            }];
        }
        if relays.is_empty() {
            return Err("`[[relays]]` must contain at least one relay when sharing".into());
        }
        if let Some(token) = cli.relay_token.as_ref() {
            if relays.len() > 1 {
                return Err(format!(
                    "`--relay-token` cannot be broadcast to {} relays; configure per-relay tokens or select one with `--relay`",
                    relays.len()
                ));
            }
            // `relays` is always non-empty here.
            relays[0].token = Some(token.clone());
        }
        Some(relays)
    } else {
        None
    };

    Ok(ResolvedConfig {
        host,
        auto_save: file.auto_save,
        port,
        open,
        rex,
        assets_dir,
        font_family,
        font_size: file.font_size,
        line_height: file.line_height,
        content_width: file.content_width,
        text_align,
        custom_css,
        close_grace_ms,
        share,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(name: &str) -> Self {
            let unique = format!(
                "wedit-cfg-test-{}-{}-{}",
                name,
                std::process::id(),
                SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            );
            let path = std::env::temp_dir().join(unique);
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn resolves_default_config_path_with_xdg_priority() {
        assert_eq!(
            default_config_path_with(Some(OsStr::new("/tmp/xdg")), Some(OsStr::new("/home/u"))),
            Some(PathBuf::from("/tmp/xdg/wedit/config.toml"))
        );
        assert_eq!(
            default_config_path_with(Some(OsStr::new("")), Some(OsStr::new("/home/u"))),
            Some(PathBuf::from("/home/u/.config/wedit/config.toml"))
        );
        assert_eq!(
            default_config_path_with(None, Some(OsStr::new("/home/u"))),
            Some(PathBuf::from("/home/u/.config/wedit/config.toml"))
        );
        assert_eq!(default_config_path_with(None, None), None);
    }

    #[test]
    fn missing_default_config_is_silent_but_missing_explicit_errors() {
        let tmp = TempDir::new("missing");
        let missing = tmp.path.join("nope.toml");

        let default_ok = load_config_with_default(None, Some(&missing)).unwrap();
        assert_eq!(default_ok, FileConfig::default());

        let explicit_err = load_config_with_default(Some(&missing), None).unwrap_err();
        assert!(explicit_err.contains("failed to read config file"));
    }

    #[test]
    fn loads_valid_toml_and_rejects_invalid_toml() {
        let tmp = TempDir::new("parse");
        let cfg_path = tmp.path.join("config.toml");
        std::fs::write(
            &cfg_path,
            r#"
                host = "0.0.0.0"
                port = 4321
                open = false
                rex = "on"
                assets_dir = "assets"
                font_family = "Inter, sans-serif"
            "#,
        )
        .unwrap();

        let loaded = load_config_with_default(Some(&cfg_path), None).unwrap();
        assert_eq!(loaded.host.as_deref(), Some("0.0.0.0"));
        assert_eq!(loaded.port, Some(4321));
        assert_eq!(loaded.open, Some(false));
        assert_eq!(loaded.rex.as_deref(), Some("on"));
        assert_eq!(loaded.assets_dir.as_deref(), Some("assets"));
        assert_eq!(loaded.font_family.as_deref(), Some("Inter, sans-serif"));

        let bad_path = tmp.path.join("bad.toml");
        std::fs::write(&bad_path, "port = [unclosed").unwrap();
        assert!(load_config_with_default(None, Some(&bad_path)).is_err());
    }

    #[test]
    fn merge_respects_cli_over_file_over_defaults() {
        let empty_cli = CliOverrides::default();
        let empty_file = FileConfig::default();

        // 1. Built-in defaults
        let defaults = merge_config(&empty_cli, &empty_file).unwrap();
        assert_eq!(
            defaults,
            ResolvedConfig {
                host: "127.0.0.1".to_string(),
                auto_save: AutoSaveMode::Markdown,
                port: None,
                open: true,
                rex: RexMode::Auto,
                assets_dir: String::new(),
                font_family: None,
                font_size: None,
                line_height: None,
                content_width: None,
                text_align: None,
                custom_css: None,
                close_grace_ms: None,
                share: None,
            }
        );

        // 2. Config file overrides defaults
        let file = FileConfig {
            host: Some("0.0.0.0".to_string()),
            auto_save: AutoSaveMode::Markdown,
            port: Some(8080),
            open: Some(false),
            rex: Some("on".to_string()),
            assets_dir: Some("./assets/".to_string()),
            font_family: Some("  IBM Plex Sans  ".to_string()),
            font_size: Some(15),
            line_height: Some(1.65),
            content_width: Some(760),
            text_align: Some("justify".to_string()),
            custom_css: Some("  custom.css  ".to_string()),
            close_grace_ms: Some(0),
            ..Default::default()
        };
        let from_file = merge_config(&empty_cli, &file).unwrap();
        assert_eq!(
            from_file,
            ResolvedConfig {
                host: "0.0.0.0".to_string(),
                auto_save: AutoSaveMode::Markdown,
                port: Some(8080),
                open: false,
                rex: RexMode::ForceOn,
                assets_dir: "assets".to_string(),
                font_family: Some("IBM Plex Sans".to_string()),
                font_size: Some(15),
                line_height: Some(1.65),
                content_width: Some(760),
                text_align: Some("justify".to_string()),
                custom_css: Some(PathBuf::from("custom.css")),
                close_grace_ms: Some(0),
                share: None,
            }
        );

        // 3. CLI overrides config file
        let cli = CliOverrides {
            host: Some("127.0.0.2".to_string()),
            port: Some(9090),
            no_open: true,
            ..Default::default()
        };
        let file_for_override = FileConfig {
            host: Some("0.0.0.0".to_string()),
            port: Some(8080),
            open: Some(true),
            rex: Some("on".to_string()),
            assets_dir: Some("assets".to_string()),
            font_family: Some("".to_string()),
            font_size: None,
            line_height: None,
            content_width: None,
            text_align: None,
            custom_css: Some("custom.css".to_string()),
            close_grace_ms: Some(250),
            ..Default::default()
        };
        let from_cli = merge_config(&cli, &file_for_override).unwrap();
        assert_eq!(
            from_cli,
            ResolvedConfig {
                host: "127.0.0.2".to_string(),
                auto_save: AutoSaveMode::Markdown,
                port: Some(9090),
                open: false,
                rex: RexMode::ForceOn,
                assets_dir: "assets".to_string(),
                font_family: None,
                font_size: None,
                line_height: None,
                content_width: None,
                text_align: None,
                custom_css: Some(PathBuf::from("custom.css")),
                close_grace_ms: Some(250),
                share: None,
            }
        );
    }

    #[test]
    fn rejects_invalid_rex_and_unsafe_assets_dir() {
        let cli = CliOverrides::default();
        let bad_rex = FileConfig {
            rex: Some("maybe".to_string()),
            ..Default::default()
        };
        assert!(merge_config(&cli, &bad_rex).is_err());

        let traversal_assets = FileConfig {
            assets_dir: Some("../outside".to_string()),
            ..Default::default()
        };
        assert!(merge_config(&cli, &traversal_assets).is_err());

        let abs_assets = FileConfig {
            assets_dir: Some("/tmp/assets".to_string()),
            ..Default::default()
        };
        assert!(merge_config(&cli, &abs_assets).is_err());
    }

    #[test]
    fn share_uses_official_relay_by_default() {
        let cli = CliOverrides {
            share: true,
            ..Default::default()
        };
        let file = FileConfig {
            relay_token: Some("other-token".to_string()),
            ..Default::default()
        };
        let resolved = merge_config(&cli, &file).unwrap();
        assert_eq!(
            resolved.share,
            Some(vec![ShareConfig {
                base: DEFAULT_RELAY.to_string(),
                token: None,
            }])
        );
    }

    #[test]
    fn share_prefers_configured_relay_and_its_token() {
        let cli = CliOverrides {
            share: true,
            ..Default::default()
        };
        let file = FileConfig {
            relay: Some("https://edit.example.com".to_string()),
            relay_token: Some("saved-token".to_string()),
            ..Default::default()
        };
        let resolved = merge_config(&cli, &file).unwrap();
        assert_eq!(
            resolved.share,
            Some(vec![ShareConfig {
                base: "https://edit.example.com".to_string(),
                token: Some("saved-token".to_string()),
            }])
        );
    }

    #[test]
    fn cli_relay_override_does_not_inherit_other_relay_token() {
        let cli = CliOverrides {
            relay: Some("https://other.example.com".to_string()),
            ..Default::default()
        };
        let file = FileConfig {
            relay: Some("https://edit.example.com".to_string()),
            relay_token: Some("saved-token".to_string()),
            ..Default::default()
        };
        let resolved = merge_config(&cli, &file).unwrap();
        assert_eq!(
            resolved.share,
            Some(vec![ShareConfig {
                base: "https://other.example.com".to_string(),
                token: None,
            }])
        );

        let explicit_cli = CliOverrides {
            relay: Some("https://other.example.com".to_string()),
            relay_token: Some("cli-token".to_string()),
            ..Default::default()
        };
        let resolved = merge_config(&explicit_cli, &file).unwrap();
        assert_eq!(
            resolved.share,
            Some(vec![ShareConfig {
                base: "https://other.example.com".to_string(),
                token: Some("cli-token".to_string()),
            }])
        );
    }

    #[test]
    fn ordered_relays_and_token_overrides() {
        let file: FileConfig = toml::from_str(
            r#"
            [[relays]]
            url = "https://a.example.com"
            [[relays]]
            url = "https://b.example.com"
            token = "token-b"
        "#,
        )
        .unwrap();
        let mut cli = CliOverrides::default();
        assert!(merge_config(&cli, &file).unwrap().share.is_none());
        cli.share = true;
        let targets = || merge_config(&cli, &file).unwrap().share.unwrap();
        assert_eq!(targets()[0].base, "https://a.example.com");
        assert_eq!(targets()[1].token.as_deref(), Some("token-b"));
        cli.relay_token = Some("override".into());
        assert!(merge_config(&cli, &file)
            .unwrap_err()
            .contains("--relay-token"));
        cli.relay = Some("https://b.example.com".into());
        let selected = merge_config(&cli, &file).unwrap().share.unwrap();
        assert_eq!(selected.len(), 1);
        assert_eq!(selected[0].token.as_deref(), Some("override"));
        cli.relay_token = None;
        assert_eq!(
            merge_config(&cli, &file).unwrap().share.unwrap()[0]
                .token
                .as_deref(),
            Some("token-b")
        );
        cli.relay = Some(DEFAULT_RELAY.into());
        assert!(merge_config(&cli, &file).unwrap().share.unwrap()[0]
            .token
            .is_none());
    }

    #[test]
    fn reject_empty_or_mixed_relay_config() {
        let cli = CliOverrides {
            share: true,
            ..Default::default()
        };
        for old in [
            "",
            "relay = 'https://a.example.com'",
            "relay_token = 'secret'",
        ] {
            let file = toml::from_str(&format!("{old}\nrelays = []")).unwrap();
            let err = merge_config(&cli, &file).unwrap_err();
            assert!(err.contains(if old.is_empty() {
                "at least one"
            } else {
                "cannot mix"
            }));
        }
    }

    #[test]
    fn auto_save_defaults_to_markdown() {
        assert_eq!(FileConfig::default().auto_save, AutoSaveMode::Markdown);
        let resolved = merge_config(&CliOverrides::default(), &FileConfig::default()).unwrap();
        assert_eq!(resolved.auto_save, AutoSaveMode::Markdown);
    }

    #[test]
    fn auto_save_accepts_valid_values_and_rejects_invalid() {
        let tmp = TempDir::new("auto-save");
        for (raw, expected) in [
            ("off", AutoSaveMode::Off),
            ("md", AutoSaveMode::Markdown),
            ("markdown", AutoSaveMode::Markdown),
            ("all", AutoSaveMode::All),
        ] {
            let cfg_path = tmp.path.join(format!("{raw}.toml"));
            std::fs::write(&cfg_path, format!("auto_save = \"{raw}\"\n")).unwrap();
            let loaded = load_config_with_default(Some(&cfg_path), None).unwrap();
            assert_eq!(loaded.auto_save, expected);
            let resolved = merge_config(&CliOverrides::default(), &loaded).unwrap();
            assert_eq!(resolved.auto_save, expected);
        }

        let bad_path = tmp.path.join("bad.toml");
        std::fs::write(&bad_path, "auto_save = \"sometimes\"\n").unwrap();
        let err = load_config_with_default(Some(&bad_path), None).unwrap_err();
        assert!(err.contains("failed to parse config file"));
    }

    #[test]
    fn config_template_is_all_comments_and_uncommented_lines_parse() {
        let parsed: FileConfig = toml::from_str(CONFIG_TEMPLATE).unwrap();
        assert_eq!(parsed, FileConfig::default());

        // Uncommenting every `key = value` example in the template must stay valid
        // against FileConfig and merge_config.
        let uncommented: String = CONFIG_TEMPLATE
            .lines()
            .filter_map(|line| {
                let rest = line.strip_prefix("# ")?;
                let (key, _) = rest.split_once(" = ")?;
                (!key.is_empty() && key.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
                    .then_some(rest)
            })
            .collect::<Vec<_>>()
            .join("\n");
        let parsed_all: FileConfig = toml::from_str(&uncommented).unwrap();
        assert!(merge_config(&CliOverrides::default(), &parsed_all).is_ok());
    }

    #[test]
    fn resolve_config_path_prefers_wedit_config_then_default() {
        assert_eq!(
            resolve_config_path_with(
                Some(OsStr::new("/tmp/custom.toml")),
                Some(PathBuf::from("/home/u/.config/wedit/config.toml")),
            )
            .unwrap(),
            PathBuf::from("/tmp/custom.toml")
        );
        assert_eq!(
            resolve_config_path_with(
                Some(OsStr::new("")),
                Some(PathBuf::from("/home/u/.config/wedit/config.toml")),
            )
            .unwrap(),
            PathBuf::from("/home/u/.config/wedit/config.toml")
        );
        assert!(resolve_config_path_with(None, None).is_err());
    }

    #[test]
    fn ensure_config_file_creates_template_once_and_never_overwrites() {
        let tmp = TempDir::new("ensure");
        let cfg_path = tmp.path.join("nested").join("config.toml");

        assert!(ensure_config_file(&cfg_path).unwrap());
        assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), CONFIG_TEMPLATE);

        std::fs::write(&cfg_path, "port = 4321\n").unwrap();
        assert!(!ensure_config_file(&cfg_path).unwrap());
        assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), "port = 4321\n");
    }
}
