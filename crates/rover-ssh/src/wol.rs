//! Wake-on-LAN (WOL) magic packet construction, UDP broadcast, and host reachability poll.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

/// Parses a MAC address (`AA:BB:CC:DD:EE:FF` or `AA-BB-CC-DD-EE-FF`) into 6 bytes.
pub fn parse_mac_address(mac: &str) -> Result<[u8; 6], String> {
    let parts: Vec<&str> = mac.trim().split([':', '-']).collect();
    if parts.len() != 6 {
        return Err(format!("invalid MAC address: {mac:?}"));
    }
    let mut out = [0u8; 6];
    for (i, p) in parts.iter().enumerate() {
        if p.len() != 2 {
            return Err(format!("invalid MAC octet {p:?}"));
        }
        out[i] = u8::from_str_radix(p, 16)
            .map_err(|_| format!("invalid hex MAC octet {p:?}"))?;
    }
    Ok(out)
}

/// Builds a 102-byte Wake-on-LAN magic packet (`6×0xFF` followed by `16×MAC`).
pub fn build_magic_packet(mac: [u8; 6]) -> [u8; 102] {
    let mut pkt = [0u8; 102];
    pkt[..6].fill(0xFF);
    for i in 0..16 {
        let start = 6 + i * 6;
        pkt[start..start + 6].copy_from_slice(&mac);
    }
    pkt
}

/// Sends a Wake-on-LAN magic packet via UDP broadcast (default `255.255.255.255:9`).
pub fn send_wol_magic_packet(
    mac: &str,
    broadcast_addr: Option<&str>,
    port: u16,
) -> Result<(), String> {
    let mac_bytes = parse_mac_address(mac)?;
    let packet = build_magic_packet(mac_bytes);
    let ip: IpAddr = match broadcast_addr {
        Some(s) if !s.trim().is_empty() => s
            .trim()
            .parse()
            .map_err(|e| format!("invalid broadcast IP {s:?}: {e}"))?,
        _ => IpAddr::V4(Ipv4Addr::BROADCAST),
    };
    let target = SocketAddr::new(ip, if port == 0 { 9 } else { port });
    let bind_addr: SocketAddr = if ip.is_ipv6() {
        SocketAddr::from(([0u16; 8], 0))
    } else {
        SocketAddr::from(([0, 0, 0, 0], 0))
    };
    let sock = UdpSocket::bind(bind_addr).map_err(|e| format!("bind wol socket: {e}"))?;
    sock.set_broadcast(true)
        .map_err(|e| format!("enable broadcast: {e}"))?;
    sock.send_to(&packet, target)
        .map_err(|e| format!("send wol packet: {e}"))?;
    Ok(())
}

/// Sends WOL packet and polls TCP `probe_addr` until reachable or `timeout` elapses.
pub async fn wake_and_wait(
    mac: &str,
    broadcast_addr: Option<&str>,
    wol_port: u16,
    probe_addr: &str,
    timeout: Duration,
) -> Result<u64, String> {
    send_wol_magic_packet(mac, broadcast_addr, wol_port)?;
    if probe_addr.trim().is_empty() {
        return Ok(0);
    }
    let started = Instant::now();
    let deadline = started + timeout;
    loop {
        if tokio::time::timeout(
            Duration::from_secs(2),
            tokio::net::TcpStream::connect(probe_addr),
        )
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false)
        {
            return Ok(started.elapsed().as_millis() as u64);
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "host {probe_addr} did not wake within {}s",
                timeout.as_secs()
            ));
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}
