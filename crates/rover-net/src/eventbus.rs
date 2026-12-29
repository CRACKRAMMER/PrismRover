//! Monotonic durable + ephemeral EventBus for WebSocket & WebRTC P2P clients.

use crate::outbound;
use chrono::Utc;
use rover_protocol::{Notification, StoredEvent, JSONRPC_VERSION};
use rover_store::Store;
use serde::Serialize;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

pub const EVENT_BUS_CAPACITY: usize = 4096;

/// Structured broadcast envelope carrying event visibility metadata alongside
/// the pre-serialized JSON-RPC 2.0 Notification frame.
#[derive(Debug, Clone)]
pub struct BusEnvelope {
    pub event_id: i64,
    pub stream: String,
    pub method: String,
    pub payload: Value,
    pub frame: String,
}

pub struct EventBus {
    store: Arc<Store>,
    publish: std::sync::Mutex<()>,
    tx: broadcast::Sender<String>,
    peers: Mutex<Vec<outbound::Sender<Arc<BusEnvelope>>>>,
}

pub struct EnvelopeStream(outbound::Receiver<Arc<BusEnvelope>>);

impl EnvelopeStream {
    pub async fn recv(&mut self) -> Result<Arc<BusEnvelope>, broadcast::error::RecvError> {
        match self.0.recv().await {
            Some(value) => Ok(value),
            None if self.0.lagged() => Err(broadcast::error::RecvError::Lagged(1)),
            None => Err(broadcast::error::RecvError::Closed),
        }
    }
}

impl EventBus {
    pub fn new(store: Arc<Store>) -> Self {
        let (tx, _) = broadcast::channel(EVENT_BUS_CAPACITY);
        Self {
            store,
            tx,
            peers: Mutex::default(),
            publish: Default::default(),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<String> {
        self.tx.subscribe()
    }

    pub fn subscribe_envelopes(&self) -> EnvelopeStream {
        let (tx, rx) = outbound::channel(EVENT_BUS_CAPACITY);
        let mut peers = self.peers.lock().expect("event subscribers lock");
        peers.retain(|peer| !peer.is_closed());
        peers.push(tx);
        EnvelopeStream(rx)
    }

    // Each peer retains only its own unread frames. Dropping a lagged sender
    // immediately wakes the writer and triggers replay on that connection.
    // Publication never awaits a slow socket, PTY or data channel.
    fn fan_out(&self, build: impl FnOnce() -> BusEnvelope) {
        let mut peers = self.peers.lock().expect("event subscribers lock");
        if peers.is_empty() {
            return;
        }
        let envelope = Arc::new(build());
        let cost = envelope.frame.len().saturating_mul(2);
        peers.retain(|peer| {
            if peer.is_closed() {
                return false;
            }
            if peer.try_send(Arc::clone(&envelope), cost) {
                return true;
            }
            peer.mark_lagged();
            false
        });
    }

    /// Persists an event into SQLite with a monotonic `eventId` and fans out
    /// a JSON-RPC 2.0 Notification frame to authorized connected clients.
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
        self.broadcast_committed(&ev);
        Ok(ev)
    }

    pub fn set_thread_done(
        &self,
        id: &str,
        done: bool,
        expected: i64,
    ) -> rover_store::StoreResult<rover_protocol::ThreadMark> {
        let _order = self.publish.lock()
            .map_err(|_| rover_store::StoreError::Invalid("publication lock poisoned".into()))?;
        let (mark, event) = self.store.set_thread_done(id, done, expected)?;
        if let Some(event) = event {
            self.broadcast_committed(&event);
        }
        Ok(mark)
    }

    pub fn commit_decision(
        &self,
        turn: i32,
        change: rover_store::DecisionChange<'_>,
        caller: Option<&rover_store::DecisionCaller>,
    ) -> rover_store::StoreResult<()> {
        let _order = self.publish.lock()
            .map_err(|_| rover_store::StoreError::Invalid("publication lock poisoned".into()))?;
        let event = self.store.commit_decision(turn, change, caller)?;
        self.broadcast_committed(&event);
        Ok(())
    }

    pub fn commit_idle_runtime(
        &self,
        thread: &rover_protocol::Thread,
        change: rover_protocol::ThreadEventNotification,
    ) -> Result<rover_protocol::Thread, String> {
        let _order = self.publish.lock().map_err(|_| "publication lock poisoned")?;
        let (saved, event) = self.store.commit_idle_runtime(thread, Some(change)).map_err(|e| e.to_string())?;
        if let Some(event) = event {
            self.broadcast_committed(&event);
        }
        Ok(saved)
    }

    pub fn commit_compaction(
        &self,
        guard: rover_store::CompactionGuard,
        record: &rover_protocol::ContextCompactionRecord,
    ) -> Result<(), String> {
        let _order = self.publish.lock().map_err(|_| "publication lock poisoned")?;
        for event in self.store.commit_compaction(guard, record).map_err(|e| e.to_string())? {
            self.broadcast_committed(&event);
        }
        Ok(())
    }

    pub fn accept_prompt(
        &self,
        thread: &mut rover_protocol::Thread,
        notification: &rover_protocol::ThreadEventNotification,
        receipt: Option<rover_store::PromptReceipt<'_>>,
    ) -> Result<rover_store::ScopedReceiptAdmission, String> {
        let _order = self
            .publish
            .lock()
            .map_err(|_| "publication lock poisoned")?;
        let (admission, event) = self
            .store
            .accept_prompt(thread, notification, receipt)
            .map_err(|e| e.to_string())?;
        if let Some(event) = event {
            self.broadcast_committed(&event);
        }
        Ok(admission)
    }

    pub fn settle_steer(
        &self,
        thread: &str,
        claim: &rover_store::QueuedPromptItem,
        result: rover_store::queue::SteerResult,
    ) -> Result<(), String> {
        let _order = self
            .publish
            .lock()
            .map_err(|_| "publication lock poisoned")?;
        if let Some(event) = self
            .store
            .settle_steer(thread, claim, result)
            .map_err(|e| e.to_string())?
        {
            self.broadcast_committed(&event);
        }
        Ok(())
    }

    fn broadcast_committed(&self, ev: &StoredEvent) {
        let notif = Notification {
            jsonrpc: JSONRPC_VERSION.to_string(),
            method: ev.method.clone(),
            params: ev.payload.clone(),
            event_id: ev.event_id,
            timestamp: ev.created_at.clone(),
        };
        if let Ok(frame) = serde_json::to_string(&notif) {
            if self.tx.receiver_count() > 0 {
                let _ = self.tx.send(frame.clone());
            }
            self.fan_out(|| BusEnvelope {
                event_id: ev.event_id,
                stream: ev.stream.clone(),
                method: ev.method.clone(),
                payload: ev.payload.clone(),
                frame,
            });
        }
    }

    /// Broadcasts an ephemeral notification (not persisted to SQLite; e.g. streaming deltas, `fs.changed`).
    pub fn publish_ephemeral<T: Serialize>(&self, method: &str, payload: &T) {
        let Ok(params) = serde_json::to_value(payload) else {
            return;
        };
        let notif = Notification {
            jsonrpc: JSONRPC_VERSION.to_string(),
            method: method.to_string(),
            params: params.clone(),
            event_id: 0,
            timestamp: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true),
        };
        if let Ok(frame) = serde_json::to_string(&notif) {
            if self.tx.receiver_count() > 0 {
                let _ = self.tx.send(frame.clone());
            }
            self.fan_out(|| BusEnvelope {
                event_id: 0,
                stream: "ephemeral".to_string(),
                method: method.to_string(),
                payload: params,
                frame,
            });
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

    #[tokio::test]
    async fn pressure_on_one_peer_does_not_delay_another_or_become_unbounded() {
        let store = Arc::new(Store::open(":memory:").unwrap());
        let bus = EventBus::new(store.clone());
        let mut slow = bus.subscribe_envelopes();
        let mut fast = bus.subscribe_envelopes();
        let body = "a".repeat(512 * 1024);
        for index in 0..80 {
            bus.publish_ephemeral(
                rover_protocol::EVENT_THREAD_EVENT,
                &serde_json::json!({"index":index,"body":body}),
            );
            let event = fast.recv().await.unwrap();
            assert_eq!(event.payload["index"], index);
        }
        let saved = bus
            .publish_durable(
                "test",
                rover_protocol::EVENT_THREAD_EVENT,
                &serde_json::json!({"finished":true}),
            )
            .unwrap();
        assert_eq!(fast.recv().await.unwrap().event_id, saved.event_id);
        assert!(matches!(
            slow.recv().await,
            Err(broadcast::error::RecvError::Lagged(_))
        ));
        let (events, _) = store.list_events_after(0, 10).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_id, saved.event_id);
    }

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
        let mut last = 0;
        let mut received = 0;
        while let Ok(frame) = rx.try_recv() {
            let v: Value = serde_json::from_str(&frame).unwrap();
            let cursor = v["eventId"].as_i64().unwrap();
            assert_eq!(cursor, last + 1);
            last = cursor;
            received += 1;
        }
        assert_eq!(received, 600);
        assert_eq!(last, 600);
        let (page, more) = store.list_events_after(0, 500).unwrap();
        assert!(more);
        let (tail, more) = store
            .list_events_after(page.last().unwrap().event_id, 500)
            .unwrap();
        assert!(!more);
        assert_eq!(tail.len(), 100);
    }

    #[test]
    fn broadcast_capacity_absorbs_bursts_and_reports_lag_above_4096() {
        let store = Arc::new(Store::open(":memory:").unwrap());
        let bus = EventBus::new(store);
        let mut rx = bus.subscribe();

        // Bursty streaming well past the legacy 512 limit must NOT trigger Lagged.
        for i in 0..2000u32 {
            bus.publish_ephemeral("agent.delta", &i);
        }
        let mut count = 0;
        while rx.try_recv().is_ok() {
            count += 1;
        }
        assert_eq!(count, 2000);

        // Exceeding 4096 still surfaces Lagged cleanly.
        for i in 0..(EVENT_BUS_CAPACITY + 32) {
            bus.publish_ephemeral("agent.delta", &i);
        }
        assert!(matches!(
            rx.try_recv(),
            Err(broadcast::error::TryRecvError::Lagged(32))
        ));
    }
}
