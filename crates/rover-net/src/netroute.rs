//! Non-intrusive multi-network discovery (LAN / Tailscale / ZeroTier / IPv6).
//!
//! Strictly read-only: NEVER embeds `tsnet` and NEVER starts, stops, or hijacks
//! the host's existing `tailscaled` or `zerotier-one` daemons.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::process::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RouteKind {
    Lan,
    Tailscale,
    ZeroTier,
    Ipv6,
    Loopback,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub kind: RouteKind,
    pub interface: String,
    pub ip: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dns_name: String,
    /// Lower value = higher preference (`LAN 10 -> Tailscale 20 -> ZeroTier 30 -> IPv6 40 -> Loopback 90`).
    pub priority: u16,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryResult {
    pub routes: Vec<Route>,
    pub has_lan: bool,
    pub has_tailscale: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tailscale_dns_name: String,
    pub has_zero_tier: bool,
    pub has_public_ipv6: bool,
}

/// Inspects active host network interfaces (read-only) to classify LAN, Tailscale,
/// ZeroTier, and global unicast IPv6 candidates.
pub fn discover_routes() -> DiscoveryResult {
    let ts_dns = query_tailscale_magic_dns();
    let Ok(ifaces) = if_addrs::get_if_addrs() else {
        return DiscoveryResult::default();
    };

    let mut routes = Vec::new();
    let mut seen = HashSet::new();
    for iface in ifaces {
        let ip = iface.ip();
        if ip.is_unspecified() || ip.is_multicast() || is_link_local(ip) {
            continue;
        }
        let Some((kind, priority)) = classify_address(&iface.name, ip) else {
            continue;
        };
        let ip_str = ip.to_string();
        let key = format!("{kind:?}|{ip_str}");
        if !seen.insert(key) {
            continue;
        }
        let dns_name = if kind == RouteKind::Tailscale {
            ts_dns.clone()
        } else {
            String::new()
        };
        routes.push(Route {
            kind,
            interface: iface.name,
            ip: ip_str,
            dns_name,
            priority,
        });
    }

    routes.sort_by(|a, b| a.priority.cmp(&b.priority).then_with(|| a.ip.cmp(&b.ip)));
    let mut res = DiscoveryResult {
        tailscale_dns_name: ts_dns,
        ..Default::default()
    };
    for r in &routes {
        match r.kind {
            RouteKind::Lan => res.has_lan = true,
            RouteKind::Tailscale => res.has_tailscale = true,
            RouteKind::ZeroTier => res.has_zero_tier = true,
            RouteKind::Ipv6 => res.has_public_ipv6 = true,
            RouteKind::Loopback => {}
        }
    }
    res.routes = routes;
    res
}

/// Classifies an `(interface, ip)` pair into PrismRover's priority tiers:
/// `LAN (10) -> Tailscale (20) -> ZeroTier (30) -> Public IPv6 (40) -> Loopback (90)`.
pub fn classify_address(iface_name: &str, ip: IpAddr) -> Option<(RouteKind, u16)> {
    if ip.is_loopback() {
        return Some((RouteKind::Loopback, 90));
    }
    let lower = iface_name.trim().to_ascii_lowercase();

    if lower.starts_with("zt") || lower.contains("zerotier") {
        return Some((RouteKind::ZeroTier, if ip.is_ipv4() { 30 } else { 31 }));
    }

    if is_tailscale_ip(ip) || lower.starts_with("tailscale") {
        return Some((RouteKind::Tailscale, if ip.is_ipv4() { 20 } else { 21 }));
    }

    if is_container_bridge(&lower) {
        return None;
    }

    match ip {
        IpAddr::V4(v4) => {
            if v4.is_private() {
                Some((RouteKind::Lan, 10))
            } else {
                None
            }
        }
        IpAddr::V6(v6) => {
            if is_ipv6_ula(v6) {
                Some((RouteKind::Lan, 15))
            } else if is_ipv6_global(v6) {
                Some((RouteKind::Ipv6, 40))
            } else {
                None
            }
        }
    }
}

pub fn resolve_bind_addr(mode: &str, port: u16, disc: &DiscoveryResult) -> Result<String, String> {
    if port == 0 {
        return Err("invalid port 0".to_string());
    }
    match mode.trim().to_ascii_lowercase().as_str() {
        "" | "local" => Ok(format!("127.0.0.1:{port}")),
        "auto" | "all" => Ok(format!("0.0.0.0:{port}")),
        "lan" => disc
            .routes
            .iter()
            .find(|r| r.kind == RouteKind::Lan)
            .map(|r| format_host_port(&r.ip, port))
            .ok_or_else(|| "netroute: no active LAN interface found".to_string()),
        "tailscale" => disc
            .routes
            .iter()
            .find(|r| r.kind == RouteKind::Tailscale)
            .map(|r| format_host_port(&r.ip, port))
            .ok_or_else(|| "netroute: no active Tailscale interface (100.64.0.0/10) found".into()),
        "zerotier" => disc
            .routes
            .iter()
            .find(|r| r.kind == RouteKind::ZeroTier)
            .map(|r| format_host_port(&r.ip, port))
            .ok_or_else(|| "netroute: no active ZeroTier (zt*) interface found".into()),
        other => {
            if let Ok(ip) = other.parse::<IpAddr>() {
                return Ok(format_host_port(&ip.to_string(), port));
            }
            Err(format!(
                "netroute: unsupported bind mode {other:?} (use local|auto|lan|tailscale|zerotier)"
            ))
        }
    }
}

pub fn build_advertised_endpoints(
    disc: &DiscoveryResult,
    port: u16,
    scheme: &str,
) -> Vec<String> {
    let scheme = if scheme.is_empty() { "wss" } else { scheme };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut magic_added = false;
    for r in &disc.routes {
        if r.kind == RouteKind::Loopback {
            continue;
        }
        if r.kind == RouteKind::Tailscale && !disc.tailscale_dns_name.is_empty() && !magic_added {
            let u = format!(
                "{scheme}://{}/ws",
                format_host_port(&disc.tailscale_dns_name, port)
            );
            if seen.insert(u.clone()) {
                out.push(u);
            }
            magic_added = true;
        }
        let u = format!("{scheme}://{}/ws", format_host_port(&r.ip, port));
        if seen.insert(u.clone()) {
            out.push(u);
        }
    }
    out
}

fn format_host_port(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn is_tailscale_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let oct = v4.octets();
            // 100.64.0.0/10
            oct[0] == 100 && (oct[1] & 0xC0) == 64
        }
        IpAddr::V6(v6) => {
            let seg = v6.segments();
            // fd7a:115c:a1e0::/48
            seg[0] == 0xfd7a && seg[1] == 0x115c && seg[2] == 0xa1e0
        }
    }
}

fn is_link_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_link_local(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) == 0xfe80,
    }
}

fn is_ipv6_ula(v6: Ipv6Addr) -> bool {
    (v6.segments()[0] & 0xfe00) == 0xfc00
}

fn is_ipv6_global(v6: Ipv6Addr) -> bool {
    !v6.is_loopback()
        && !v6.is_unspecified()
        && !v6.is_multicast()
        && !is_ipv6_ula(v6)
        && (v6.segments()[0] & 0xffc0) != 0xfe80
        && v6 != Ipv4Addr::UNSPECIFIED.to_ipv6_mapped()
}

fn is_container_bridge(lower: &str) -> bool {
    ["docker", "br-", "veth", "virbr", "cni", "flannel", "kube", "podman"]
        .iter()
        .any(|p| lower.starts_with(p))
}

fn query_tailscale_magic_dns() -> String {
    let Ok(out) = Command::new("tailscale").args(["status", "--json"]).output() else {
        return String::new();
    };
    if !out.status.success() {
        return String::new();
    }
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout) else {
        return String::new();
    };
    if val.get("BackendState").and_then(|v| v.as_str()) != Some("Running") {
        return String::new();
    }
    val.pointer("/Self/DNSName")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().trim_end_matches('.').to_string())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_lan_tailscale_zerotier_ipv6_and_skips_docker_bridges() {
        assert_eq!(
            classify_address("eth0", "192.168.1.42".parse().unwrap()),
            Some((RouteKind::Lan, 10))
        );
        assert_eq!(
            classify_address("tailscale0", "100.100.12.34".parse().unwrap()),
            Some((RouteKind::Tailscale, 20))
        );
        assert_eq!(
            classify_address("zt1234abcd", "10.147.20.9".parse().unwrap()),
            Some((RouteKind::ZeroTier, 30))
        );
        assert_eq!(
            classify_address("eth0", "2001:db8::1".parse().unwrap()),
            Some((RouteKind::Ipv6, 40))
        );
        assert_eq!(
            classify_address("docker0", "172.17.0.1".parse().unwrap()),
            None
        );

        let disc = DiscoveryResult {
            routes: vec![
                Route {
                    kind: RouteKind::Lan,
                    interface: "eth0".into(),
                    ip: "192.168.1.42".into(),
                    dns_name: String::new(),
                    priority: 10,
                },
                Route {
                    kind: RouteKind::Tailscale,
                    interface: "tailscale0".into(),
                    ip: "100.100.12.34".into(),
                    dns_name: "box.tail.ts.net".into(),
                    priority: 20,
                },
            ],
            has_lan: true,
            has_tailscale: true,
            tailscale_dns_name: "box.tail.ts.net".into(),
            ..Default::default()
        };
        let eps = build_advertised_endpoints(&disc, 7420, "wss");
        assert_eq!(
            eps,
            vec![
                "wss://192.168.1.42:7420/ws",
                "wss://box.tail.ts.net:7420/ws",
                "wss://100.100.12.34:7420/ws",
            ]
        );
    }
}
