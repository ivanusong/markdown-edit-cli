use crate::config::{FileConfig, TailscaleMode};
use std::env;
use std::net::{IpAddr, Ipv4Addr};
use std::process::Stdio;
use std::time::Duration;

use tokio::net::UdpSocket;
use tokio::process::Command;

const TAILSCALE_TIMEOUT: Duration = Duration::from_millis(800);

pub fn access(config: &FileConfig, remote: bool, prefer_tailscale: bool) -> (bool, bool) {
    let tailscale = match config.tailscale {
        TailscaleMode::Auto => remote || prefer_tailscale,
        TailscaleMode::On => true,
        TailscaleMode::Off => false,
    };
    (tailscale, remote && config.lan.unwrap_or(true))
}

pub fn remote_session() -> bool {
    let ssh = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]
        .iter()
        .any(|name| env::var_os(name).is_some_and(|value| !value.is_empty()));
    let no_display = env::var_os("DISPLAY").is_none_or(|v| v.is_empty())
        && env::var_os("WAYLAND_DISPLAY").is_none_or(|v| v.is_empty());
    ssh || (cfg!(target_os = "linux") && no_display)
}

pub async fn candidate(tailscale: bool, lan: bool) -> Option<(&'static str, Ipv4Addr)> {
    if tailscale {
        if let Some(ip) = tailscale_ipv4().await {
            return Some(("Tailscale", ip));
        }
    }
    if !lan {
        return None;
    }
    if let Some(ip) = ssh_server_ipv4() {
        return Some(("Network", ip));
    }
    route_probe_ipv4().await.map(|ip| ("Network", ip))
}

async fn tailscale_ipv4() -> Option<Ipv4Addr> {
    let mut command = Command::new("tailscale");
    command
        .args(["ip", "-4"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // Silently fall back if the command is missing, hangs, or exits non-zero; never block startup.
    let output = tokio::time::timeout(TAILSCALE_TIMEOUT, command.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_tailscale_ipv4(&String::from_utf8_lossy(&output.stdout))
}

fn parse_tailscale_ipv4(output: &str) -> Option<Ipv4Addr> {
    output
        .lines()
        .filter_map(|line| line.trim().parse::<Ipv4Addr>().ok())
        .find(|ip| is_tailscale_ipv4(*ip))
}

fn is_tailscale_ipv4(ip: Ipv4Addr) -> bool {
    // Tailscale uses 100.64.0.0/10 (CGNAT), which is not a public address range.
    let [first, second, _, _] = ip.octets();
    first == 100 && (64..=127).contains(&second)
}

fn ssh_server_ipv4() -> Option<Ipv4Addr> {
    let value = env::var("SSH_CONNECTION").ok()?;
    parse_ssh_server_ipv4(&value)
}

fn parse_ssh_server_ipv4(value: &str) -> Option<Ipv4Addr> {
    // SSH_CONNECTION: "<client ip> <client port> <server ip> <server port>"
    let fields: Vec<&str> = value.split_whitespace().collect();
    if fields.len() != 4 {
        return None;
    }
    fields[0].parse::<IpAddr>().ok()?;
    fields[1].parse::<u16>().ok()?;
    let server = fields[2].parse::<Ipv4Addr>().ok()?;
    fields[3].parse::<u16>().ok()?;
    server.is_private().then_some(server)
}

async fn route_probe_ipv4() -> Option<Ipv4Addr> {
    // UDP connect sends no packets; it only asks the kernel to pick the default outbound interface address.
    let socket = UdpSocket::bind("0.0.0.0:0").await.ok()?;
    socket.connect("1.1.1.1:53").await.ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if ip.is_private() => Some(ip),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_defaults_and_overrides() {
        let defaults = FileConfig::default();
        assert_eq!(access(&defaults, true, false), (true, true));
        assert_eq!(access(&defaults, false, false), (false, false));
        assert_eq!(access(&defaults, false, true), (true, false));
        let off = toml::from_str("tailscale = 'off'\nlan = false").unwrap();
        assert_eq!(access(&off, true, true), (false, false));
        let on = toml::from_str("tailscale = 'on'").unwrap();
        assert_eq!(access(&on, false, false), (true, false));
    }

    #[test]
    fn tailscale_output_parsing() {
        assert_eq!(
            parse_tailscale_ipv4("100.64.1.2\n"),
            Some(Ipv4Addr::new(100, 64, 1, 2))
        );
        assert_eq!(
            parse_tailscale_ipv4("100.127.255.254\n"),
            Some(Ipv4Addr::new(100, 127, 255, 254))
        );
        assert_eq!(parse_tailscale_ipv4("100.128.0.1\n"), None);
        assert_eq!(parse_tailscale_ipv4("8.8.8.8\n"), None);
        assert_eq!(parse_tailscale_ipv4("not-an-ip\n"), None);
    }

    #[test]
    fn ssh_connection_uses_private_server_address() {
        assert_eq!(
            parse_ssh_server_ipv4("203.0.113.5 41234 192.168.1.20 22"),
            Some(Ipv4Addr::new(192, 168, 1, 20))
        );
        assert_eq!(
            parse_ssh_server_ipv4("10.0.0.2 55555 172.16.3.4 2222"),
            Some(Ipv4Addr::new(172, 16, 3, 4))
        );
        assert_eq!(parse_ssh_server_ipv4("203.0.113.5 41234 8.8.8.8 22"), None);
        assert_eq!(parse_ssh_server_ipv4("malformed"), None);
        assert_eq!(parse_ssh_server_ipv4("a b 10.0.0.1 22"), None);
        assert_eq!(parse_ssh_server_ipv4("1.1.1.1 1 10.0.0.1 nope"), None);
    }
}
