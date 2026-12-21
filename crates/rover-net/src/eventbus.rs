//! Monotonic durable + ephemeral EventBus for WebSocket & WebRTC P2P clients.

use chrono::Utc;
use rover_protocol::{Notification, StoredEvent, JSONRPC_VERSION};
use rover_store::Store;
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::broadcast;

pub struct EventBus {
    store: Arc<Store>,
    tx: broadcast::Sender<String>,
}

impl EventBus {
    pub fn new(store: Arc<Store>) -> Self {
        let (tx, _) = broadcast::channel(512);
        Self { store, tx }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<String> {
        self.tx.subscribe()
    }

    /// Persists an event into SQLite with a monotonic `eventId` and fans out
    /// a JSON-RPC 2.0 Notification frame to all connected clients.
    pub fn publish_durable<T: Serialize>(
        &self,
        stream: &str,
        method: &str,
        payload: &T,
    ) -> Result<StoredEvent, String> {
        let ev = self
            .store
            .append_event(stream, method, payload)
            .map_err(|e| e.to_string())?;
        let notif = Notification {
            jsonrpc: JSONRPC_VERSION.to_string(),
            method: method.to_string(),
            params: ev.payload.clone(),
            event_id: ev.event_id,
            timestamp: ev.created_at.clone(),
        };
        if let Ok(frame) = serde_json::to_string(&notif) {
            let _ = self.tx.send(frame);
        }
        Ok(ev)
    }

    /// Broadcasts an ephemeral notification (not persisted to SQLite; e.g. streaming deltas, `fs.changed`).
    pub fn publish_ephemeral<T: Serialize>(&self, method: &str, payload: &T) {
        let Ok(params) = serde_json::to_value(payload) else {
            return;
        };
        let notif = Notification {
            jsonrpc: JSONRPC_VERSION.to_string(),
            method: method.to_string(),
            params,
            event_id: 0,
            timestamp: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
        };
        if let Ok(frame) = serde_json::to_string(&notif) {
            let _ = self.tx.send(frame);
        }
    }
}

impl EventBus {
    /// Exposes a lightweight helper to wrap `Arc<EventBus>` for `rover-git`.
    pub fn publish_durable_value(
        &self,
        stream: &str,
        method: &str,
        payload: Value,
    ) -> Option<StoredEvent> {
        self.publish_durable(stream, method, &payload).ok()
    }
}
