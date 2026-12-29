//! Multi-network routing, EventBus, Axum HTTP/WS/Pinned-TLS JSON-RPC 2.0 server,
//! paired-device access control, dual-generation `rover-engine` bridge,
//! Fail-Closed No-TURN WebRTC P2P host engine, and `prover-coord` client.

pub mod access;
pub mod coord_client;
mod decision_visibility;
pub mod engine_bridge;
pub mod eventbus;
pub mod netroute;
mod outbound;
pub mod p2p;
pub mod server;
pub mod telemetry;
pub mod watchdog;

pub use access::{ClientConn, ClientRole, PtyControlRegistry};
pub use coord_client::{BlindNotifyRequest, CoordClient, SignalEnvelope};
pub use engine_bridge::{BrowserContextSnapshot, EngineBridge};
pub use eventbus::EventBus;
pub use netroute::{
    build_advertised_endpoints, classify_address, discover_routes, resolve_bind_addr,
    DiscoveryResult, Route, RouteKind,
};
pub use p2p::{
    store_peer_authorizer, validate_ice_servers, HostP2pEngine, P2pError, CHANNEL_CONTROL,
    CHANNEL_PORT_PREFIX, CHANNEL_PTY_PREFIX,
};
pub use server::{
    serve_http, serve_pinned_tls, CoordInviteInfo, MethodHandler, RpcContext, RpcServer,
    ServerOptions, VirtualSession,
};
