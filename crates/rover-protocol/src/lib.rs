//! Shared JSON-RPC 2.0 wire protocol for PrismRover (`prover`, `proverd`,
//! `prover-coord`, `rover-engine`, and four-platform Tauri native clients).
//!
//! Field names and error codes strictly match `packages/protocol/schema.ts`.

pub mod coord_endpoint;
pub mod methods;
pub mod types;
pub mod v2;

pub use methods::*;
pub use types::*;
pub use v2::*;
