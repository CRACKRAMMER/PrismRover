//! Zero-log RFC 5389 UDP STUN Binding-only server (strict Fail-Closed No-TURN).
//!
//! - Accepts ONLY `Binding Request` (`0x0001`) with RFC 5389 magic cookie `0x2112A442`.
//! - Unconditionally drops TURN `Allocate` (`0x0003`), `CreatePermission`, `Send`,
//!   `ChannelBind`, and all malformed packets.
//! - Responds with `XOR-MAPPED-ADDRESS`, `MAPPED-ADDRESS`, `SOFTWARE="prover-coord"`,
//!   and `FINGERPRINT` (IEEE CRC-32 XOR `0x5354554e`).
//! - Per-IP in-memory token bucket prevents UDP reflection abuse with zero IP logging.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;

const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;
const STUN_BINDING_REQUEST: u16 = 0x0001;
const STUN_BINDING_SUCCESS: u16 = 0x0101;
const ATTR_MAPPED_ADDRESS: u16 = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;
const ATTR_SOFTWARE: u16 = 0x8022;
const ATTR_FINGERPRINT: u16 = 0x8028;
const FINGERPRINT_XOR: u32 = 0x5354_554E;

pub struct StunServer {
    addr: SocketAddr,
    closed: Arc<AtomicBool>,
    requests_total: Arc<AtomicU64>,
    dropped_total: Arc<AtomicU64>,
    task: tokio::task::JoinHandle<()>,
}

impl StunServer {
    pub async fn start(listen_addr: &str) -> std::io::Result<Self> {
        let bind: String = if listen_addr.is_empty() {
            "0.0.0.0:3478".to_string()
        } else if listen_addr.starts_with(':') {
            format!("0.0.0.0{listen_addr}")
        } else {
            listen_addr.to_string()
        };
        let sock = UdpSocket::bind(&bind).await?;
        let addr = sock.local_addr()?;
        let closed = Arc::new(AtomicBool::new(false));
        let requests_total = Arc::new(AtomicU64::new(0));
        let dropped_total = Arc::new(AtomicU64::new(0));

        let c = closed.clone();
        let reqs = requests_total.clone();
        let drops = dropped_total.clone();
        let limiter = IpRateLimiter::new(30.0, 60.0);

        let task = tokio::spawn(async move {
            let mut buf = [0u8; 1500];
            while !c.load(Ordering::Relaxed) {
                let recv = tokio::time::timeout(
                    Duration::from_millis(250),
                    sock.recv_from(&mut buf),
                )
                .await;
                let Ok(res) = recv else { continue };
                let Ok((n, remote)) = res else {
                    if c.load(Ordering::Relaxed) {
                        break;
                    }
                    continue;
                };
                if !limiter.allow(&remote.ip().to_string()) {
                    drops.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                match build_binding_response(&buf[..n], remote) {
                    Some(resp) => {
                        if sock.send_to(&resp, remote).await.is_ok() {
                            reqs.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    None => {
                        drops.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        });

        Ok(Self {
            addr,
            closed,
            requests_total,
            dropped_total,
            task,
        })
    }

    pub fn addr(&self) -> String {
        self.addr.to_string()
    }

    pub fn stats(&self) -> (u64, u64) {
        (
            self.requests_total.load(Ordering::Relaxed),
            self.dropped_total.load(Ordering::Relaxed),
        )
    }

    pub async fn close(self) {
        self.closed.store(true, Ordering::SeqCst);
        let _ = self.task.await;
    }
}

/// Validates an incoming RFC 5389 STUN Binding Request and builds the Binding Success Response.
/// Returns `None` for any non-Binding packet (e.g., TURN Allocate) or malformed datagram.
pub fn build_binding_response(pkt: &[u8], remote: SocketAddr) -> Option<Vec<u8>> {
    if pkt.len() < 20 {
        return None;
    }
    // Top 2 bits must be 0 per RFC 5389 §6.
    if pkt[0] & 0xC0 != 0 {
        return None;
    }
    let msg_type = u16::from_be_bytes([pkt[0], pkt[1]]);
    let msg_len = u16::from_be_bytes([pkt[2], pkt[3]]) as usize;
    let cookie = u32::from_be_bytes([pkt[4], pkt[5], pkt[6], pkt[7]]);
    if cookie != STUN_MAGIC_COOKIE || !msg_len.is_multiple_of(4) || 20 + msg_len > pkt.len() {
        return None;
    }
    // Strict No-TURN: accept ONLY STUN Binding Request (0x0001).
    if msg_type != STUN_BINDING_REQUEST {
        return None;
    }
    let tx_id = &pkt[8..20];

    let mut attrs = Vec::with_capacity(96);
    push_xor_mapped_addr(&mut attrs, remote, tx_id);
    push_mapped_addr(&mut attrs, remote);
    push_attr(&mut attrs, ATTR_SOFTWARE, b"prover-coord");

    // Final length includes the 8-byte FINGERPRINT attribute.
    let total_attr_len = (attrs.len() + 8) as u16;
    let mut msg = Vec::with_capacity(20 + total_attr_len as usize);
    msg.extend_from_slice(&STUN_BINDING_SUCCESS.to_be_bytes());
    msg.extend_from_slice(&total_attr_len.to_be_bytes());
    msg.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    msg.extend_from_slice(tx_id);
    msg.extend_from_slice(&attrs);

    let fp = crc32_ieee(&msg) ^ FINGERPRINT_XOR;
    push_attr(&mut msg, ATTR_FINGERPRINT, &fp.to_be_bytes());
    Some(msg)
}

/// Builds a minimal RFC 5389 STUN Binding Request packet for probing/testing.
pub fn build_binding_request(tx_id: [u8; 12]) -> Vec<u8> {
    let mut msg = Vec::with_capacity(28);
    msg.extend_from_slice(&STUN_BINDING_REQUEST.to_be_bytes());
    msg.extend_from_slice(&8u16.to_be_bytes()); // FINGERPRINT attribute length
    msg.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    msg.extend_from_slice(&tx_id);
    let fp = crc32_ieee(&msg) ^ FINGERPRINT_XOR;
    push_attr(&mut msg, ATTR_FINGERPRINT, &fp.to_be_bytes());
    msg
}

/// Parses `XOR-MAPPED-ADDRESS` from an RFC 5389 STUN Binding Success Response.
pub fn parse_xor_mapped_address(pkt: &[u8], expected_tx_id: &[u8; 12]) -> Option<SocketAddr> {
    if pkt.len() < 20 {
        return None;
    }
    let msg_type = u16::from_be_bytes([pkt[0], pkt[1]]);
    let msg_len = u16::from_be_bytes([pkt[2], pkt[3]]) as usize;
    let cookie = u32::from_be_bytes([pkt[4], pkt[5], pkt[6], pkt[7]]);
    if msg_type != STUN_BINDING_SUCCESS
        || cookie != STUN_MAGIC_COOKIE
        || &pkt[8..20] != expected_tx_id
        || 20 + msg_len > pkt.len()
    {
        return None;
    }
    let mut pos = 20;
    let end = 20 + msg_len;
    while pos + 4 <= end {
        let attr_type = u16::from_be_bytes([pkt[pos], pkt[pos + 1]]);
        let attr_len = u16::from_be_bytes([pkt[pos + 2], pkt[pos + 3]]) as usize;
        pos += 4;
        if pos + attr_len > end {
            break;
        }
        let val = &pkt[pos..pos + attr_len];
        if attr_type == ATTR_XOR_MAPPED_ADDRESS && val.len() >= 8 {
            let family = val[1];
            let xport = u16::from_be_bytes([val[2], val[3]]) ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
            if family == 0x01 && val.len() >= 8 {
                let cbytes = STUN_MAGIC_COOKIE.to_be_bytes();
                let ip = std::net::Ipv4Addr::new(
                    val[4] ^ cbytes[0],
                    val[5] ^ cbytes[1],
                    val[6] ^ cbytes[2],
                    val[7] ^ cbytes[3],
                );
                return Some(SocketAddr::new(IpAddr::V4(ip), xport));
            }
            if family == 0x02 && val.len() >= 20 {
                let mut mask = [0u8; 16];
                mask[0..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
                mask[4..16].copy_from_slice(expected_tx_id);
                let mut octets = [0u8; 16];
                for i in 0..16 {
                    octets[i] = val[4 + i] ^ mask[i];
                }
                return Some(SocketAddr::new(
                    IpAddr::V6(std::net::Ipv6Addr::from(octets)),
                    xport,
                ));
            }
        }
        let padded = (attr_len + 3) & !3;
        pos += padded;
    }
    None
}

fn push_attr(dst: &mut Vec<u8>, attr_type: u16, value: &[u8]) {
    dst.extend_from_slice(&attr_type.to_be_bytes());
    dst.extend_from_slice(&(value.len() as u16).to_be_bytes());
    dst.extend_from_slice(value);
    let pad = (4 - (value.len() % 4)) % 4;
    for _ in 0..pad {
        dst.push(0);
    }
}

fn push_xor_mapped_addr(dst: &mut Vec<u8>, remote: SocketAddr, tx_id: &[u8]) {
    let xport = remote.port() ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    match remote.ip() {
        IpAddr::V4(v4) => {
            let cbytes = STUN_MAGIC_COOKIE.to_be_bytes();
            let o = v4.octets();
            let val = [
                0x00,
                0x01,
                (xport >> 8) as u8,
                (xport & 0xFF) as u8,
                o[0] ^ cbytes[0],
                o[1] ^ cbytes[1],
                o[2] ^ cbytes[2],
                o[3] ^ cbytes[3],
            ];
            push_attr(dst, ATTR_XOR_MAPPED_ADDRESS, &val);
        }
        IpAddr::V6(v6) => {
            let mut mask = [0u8; 16];
            mask[0..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
            mask[4..16].copy_from_slice(tx_id);
            let o = v6.octets();
            let mut val = [0u8; 20];
            val[1] = 0x02;
            val[2] = (xport >> 8) as u8;
            val[3] = (xport & 0xFF) as u8;
            for i in 0..16 {
                val[4 + i] = o[i] ^ mask[i];
            }
            push_attr(dst, ATTR_XOR_MAPPED_ADDRESS, &val);
        }
    }
}

fn push_mapped_addr(dst: &mut Vec<u8>, remote: SocketAddr) {
    let port = remote.port();
    match remote.ip() {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            let val = [
                0x00,
                0x01,
                (port >> 8) as u8,
                (port & 0xFF) as u8,
                o[0],
                o[1],
                o[2],
                o[3],
            ];
            push_attr(dst, ATTR_MAPPED_ADDRESS, &val);
        }
        IpAddr::V6(v6) => {
            let mut val = [0u8; 20];
            val[1] = 0x02;
            val[2] = (port >> 8) as u8;
            val[3] = (port & 0xFF) as u8;
            val[4..20].copy_from_slice(&v6.octets());
            push_attr(dst, ATTR_MAPPED_ADDRESS, &val);
        }
    }
}

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            if crc & 1 != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

// ============================================================================
// In-Memory Zero-Log Per-IP Token Bucket Rate Limiter
// ============================================================================

struct Bucket {
    tokens: f64,
    last: Instant,
}

pub struct IpRateLimiter {
    rate: f64,
    burst: f64,
    state: Mutex<(HashMap<String, Bucket>, Instant)>,
}

impl IpRateLimiter {
    pub fn new(rate: f64, burst: f64) -> Self {
        Self {
            rate,
            burst,
            state: Mutex::new((HashMap::new(), Instant::now())),
        }
    }

    pub fn allow(&self, ip: &str) -> bool {
        let now = Instant::now();
        let mut guard = self.state.lock().expect("limiter lock");
        let (buckets, last_gc) = &mut *guard;
        if now.duration_since(*last_gc) > Duration::from_secs(120) && buckets.len() > 1024 {
            buckets.retain(|_, b| now.duration_since(b.last) <= Duration::from_secs(300));
            *last_gc = now;
        }
        let b = buckets.entry(ip.to_string()).or_insert_with(|| Bucket {
            tokens: self.burst,
            last: now,
        });
        let elapsed = now.duration_since(b.last).as_secs_f64();
        b.last = now;
        b.tokens = (b.tokens + elapsed * self.rate).min(self.burst);
        if b.tokens < 1.0 {
            return false;
        }
        b.tokens -= 1.0;
        true
    }
}
