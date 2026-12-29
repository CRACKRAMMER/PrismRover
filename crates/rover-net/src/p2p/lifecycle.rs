use super::{HostP2pEngine, PeerEntry};
use std::{
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::time::timeout;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState as State;

impl HostP2pEngine {
    /// Remove only the current generation. A late state callback on an old
    /// handshake must never retire its replacement.
    pub(super) async fn retire(&self, id: &str, peer: &Arc<PeerEntry>) {
        {
            let mut peers = self.peers.lock().await;
            if peers.get(id).is_some_and(|item| Arc::ptr_eq(item, peer)) {
                peers.remove(id);
            }
        }
        peer.stop().await;
    }

    pub(super) fn watch_peer(self: &Arc<Self>, id: &str, peer: &Arc<PeerEntry>) {
        let watch = PeerWatch {
            engine: Arc::downgrade(self),
            id: id.to_string(),
            peer: Arc::downgrade(peer),
        };
        watch.clone().expire_if(Duration::from_secs(35), |state| {
            matches!(state, State::New | State::Connecting | State::Unspecified)
        });
        peer.pc
            .on_peer_connection_state_change(Box::new(move |state| {
                let watch = watch.clone();
                Box::pin(async move {
                    // Closing a connection synchronously inside its own callback
                    // deadlocks the transport. Avoid holding a strong pc reference.
                    match state {
                        State::Failed | State::Closed => watch.expire_if(Duration::ZERO, |_| true),
                        State::Disconnected => {
                            watch.expire_if(Duration::from_secs(10), |s| s == State::Disconnected)
                        }
                        _ => (),
                    }
                })
            }));
    }
}

impl PeerEntry {
    pub(super) async fn stop(&self) {
        if self.pc.connection_state() != State::Closed {
            let _ = timeout(Duration::from_secs(3), self.pc.close()).await;
        }
    }
}

#[derive(Clone)]
struct PeerWatch {
    engine: Weak<HostP2pEngine>,
    id: String,
    peer: Weak<PeerEntry>,
}
impl PeerWatch {
    fn expire_if(self, delay: Duration, should_retire: fn(State) -> bool) {
        tokio::spawn(async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            if let (Some(engine), Some(peer)) = (self.engine.upgrade(), self.peer.upgrade()) {
                if should_retire(peer.pc.connection_state()) {
                    engine.retire(&self.id, &peer).await;
                }
            }
        });
    }
}
