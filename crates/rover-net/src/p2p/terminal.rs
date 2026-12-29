//! Compatibility channel for read-only PTY output. Writes require the
//! lease and epoch check in pty.input on dc_control.
use super::{ClientRole, RTCDataChannel, CONTROL_CHUNK_BYTES};
use rover_pty::PtySessionHandle;
use std::{sync::Arc, time::Duration};
use tokio::sync::{oneshot, watch, OwnedSemaphorePermit};
use tokio::time::{sleep, timeout};

const DEADLINE: Duration = Duration::from_secs(10);

fn allowed(role: &ClientRole) -> bool {
    match role {
        ClientRole::LocalOwner => true,
        ClientRole::Paired { role, .. } => matches!(role().as_str(), "control" | "view"),
    }
}

async fn send(dc: &RTCDataChannel, role: &ClientRole, bytes: Vec<u8>) -> bool {
    let data = bytes::Bytes::from(bytes);
    let transfer = async {
        for offset in (0..data.len()).step_by(CONTROL_CHUNK_BYTES) {
            while dc.buffered_amount().await > 512 * 1024 {
                sleep(Duration::from_millis(8)).await;
            }
            let frame = data.slice(offset..(offset + CONTROL_CHUNK_BYTES).min(data.len()));
            if !allowed(role) || dc.send(&frame).await.is_err() {
                return false;
            }
        }
        true
    };
    matches!(timeout(DEADLINE, transfer).await, Ok(true))
}

pub(super) fn attach(
    dc: Arc<RTCDataChannel>,
    role: ClientRole,
    handle: Arc<PtySessionHandle>,
    permit: OwnedSemaphorePermit,
) {
    let (open, ready) = oneshot::channel();
    dc.on_open(Box::new(move || {
        let _ = open.send(());
        Box::pin(async {})
    }));
    let (stop, mut stopped) = watch::channel(false);
    dc.on_close(Box::new(move || {
        stop.send_replace(true);
        Box::pin(async {})
    }));
    tokio::spawn(async move {
        let _permit = permit;
        if matches!(timeout(DEADLINE, ready).await, Ok(Ok(()))) && allowed(&role) {
            let (initial, _, _, mut rx, cid) = handle.attach(None, 0);
            let pump = async {
                if !send(&dc, &role, initial).await {
                    return;
                }
                while let Some(chunk) = rx.recv().await {
                    // This old channel has no sequence metadata. On a gap
                    // force a fresh snapshot rather than show corrupt text.
                    if chunk.dropped_bytes != 0 || !send(&dc, &role, chunk.data).await {
                        return;
                    }
                }
                // Closing the data channel early can lose its final messages.
                let _ = timeout(DEADLINE, async {
                    while dc.buffered_amount().await != 0 {
                        sleep(Duration::from_millis(8)).await;
                    }
                })
                .await;
            };
            let revoked = async {
                while allowed(&role) {
                    sleep(Duration::from_millis(500)).await;
                }
            };
            tokio::select! {
                biased;
                _=stopped.changed()=>(),
                _=revoked=>(),
                _=pump=>(),
            }
            handle.detach(&cid);
        }
        let _ = timeout(Duration::from_secs(2), dc.close()).await;
    });
}
