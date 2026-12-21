//! Pure-Rust SSH subsystem (`~/.ssh/config` parser, `known_hosts`, `russh`
//! client pool + `ProxyJump` + SFTP Auto-Bootstrap + `CustomPty` bridge,
//! local/remote Port Forwarding + Dev Server Auto Port Discovery + Preview Proxy,
//! and Wake-on-LAN magic packet wake).

pub mod config_parser;
pub mod known_hosts;
pub mod manager;
pub mod ports;
pub mod wol;

pub use config_parser::{
    default_ssh_config_path, parse_ssh_config, parse_ssh_config_file, HostConfig, SshConfig,
    CONFIG_TARGET_ID_PREFIX,
};
pub use known_hosts::{check_known_host, record_known_host, HostKeyPolicy, KnownHostStatus};
pub use manager::{
    BootstrapOptions, BootstrapResult, RemoteServiceAction, SshError, SshManager, SshResult,
};
pub use ports::{
    detect_urls_in_output, discover_listening_ports, PortForwardManager, PREVIEW_PATH_PREFIX,
    PROXY_PATH_PREFIX,
};
pub use wol::{build_magic_packet, parse_mac_address, send_wol_magic_packet, wake_and_wait};
