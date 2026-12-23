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
    publish: std::sync::Mutex<()>,
    tx: broadcast::Sender<String>,
}

impl EventBus {
    pub fn new(store: Arc<Store>) -> Self {
        let (tx, _) = broadcast::channel(512);
        Self {
            store,
            tx,
            publish: Default::default(),
        }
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
        self.publish_with_thread(stream, method, payload, None)
    }

    pub fn publish_with_thread<T: Serialize>(
        &self,
        stream: &str,
        method: &str,
        payload: &T,
        thread: Option<rover_protocol::Thread>,
    ) -> Result<StoredEvent, String> {
        // Allocate the durable cursor and broadcast under the same ordering lock.
        let _order = self
            .publish
            .lock()
            .map_err(|_| "publication lock poisoned")?;
        let ev = self
            .store
            .append_with_thread(stream, method, payload, thread)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_durable_events_are_in_cursor_order_and_replayable() {
        let store = Arc::new(Store::open(":memory:").unwrap());
        let bus = Arc::new(EventBus::new(store.clone()));
        let mut rx = bus.subscribe();
        std::thread::scope(|scope| {
            for _ in 0..4 {
                let bus = bus.clone();
                scope.spawn(move || {
                    for i in 0..150 {
                        bus.publish_durable("test", "event", &i).unwrap();
                    }
                });
            }
        });
        assert!(matches!(
            rx.try_recv(),
            Err(broadcast::error::TryRecvError::Lagged(_))
        ));
        let mut last = 0;
        while let Ok(frame) = rx.try_recv() {
            let v: Value = serde_json::from_str(&frame).unwrap();
            let cursor = v["eventId"].as_i64().unwrap();
            assert!(last == 0 || cursor == last + 1);
            last = cursor;
        }
        assert_eq!(last, 600);
        let (page, more) = store.list_events_after(0, 500).unwrap();
        assert!(more);
        let (tail, more) = store
            .list_events_after(page.last().unwrap().event_id, 500)
            .unwrap();
        assert!(!more);
        assert_eq!(tail.len(), 100);
    }
}
