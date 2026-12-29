//! Match WebSocket admission semantics. The read callback only assembles one
//! frame, so an RPC waiting for an answer cannot stall that very answer.
use super::{
    ClientRole, DataChannelMessage, HostP2pEngine, RTCDataChannel, CONTROL_CHUNK_BYTES,
    MAX_CONTROL_FRAME_BYTES,
};
use crate::server::MAX_INFLIGHT_RPC_PER_CONN;
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::{Mutex, Semaphore},
    time::{sleep, timeout},
};

const DEADLINE: Duration = Duration::from_secs(10);

async fn send(dc: &RTCDataChannel, text: &str) -> Result<(), webrtc::Error> {
    let mut tail = text;
    loop {
        while dc.buffered_amount().await > 512 * 1024 {
            sleep(Duration::from_millis(8)).await;
        }
        if tail.len() <= CONTROL_CHUNK_BYTES {
            dc.send_text(tail.to_owned()).await?;
            return Ok(());
        }
        let mut n = CONTROL_CHUNK_BYTES;
        while !tail.is_char_boundary(n) {
            n -= 1;
        }
        dc.send(&bytes::Bytes::copy_from_slice(&tail.as_bytes()[..n]))
            .await?;
        tail = &tail[n..];
    }
}

pub(super) fn attach(engine: &HostP2pEngine, dc: Arc<RTCDataChannel>, role: ClientRole) {
    let mut session = engine.server.open_virtual_session(false, role);
    let conn = session.conn().clone();
    let server = engine.server.clone();
    let channel = dc.clone();
    let mut stop = conn.closed_signal();
    tokio::spawn(async move {
        while let Some(frame) = session.next_outgoing().await {
            tokio::select! {
              biased;
              _=stop.wait_for(|v|*v)=>break,
              sent=timeout(DEADLINE,send(&channel,&frame))=>if !matches!(sent,Ok(Ok(()))){break;}
            }
        }
        session.close();
        let _ = timeout(Duration::from_secs(2), channel.close()).await;
    });
    let partial = Arc::new(Mutex::new(Vec::<u8>::new()));
    let slots = Arc::new(Semaphore::new(MAX_INFLIGHT_RPC_PER_CONN));
    let bytes = Arc::new(Semaphore::new(MAX_CONTROL_FRAME_BYTES));
    let receiver = conn.clone();
    dc.on_message(Box::new(move |msg: DataChannelMessage| {
        let (partial, conn, server, slots, bytes) = (
            partial.clone(),
            receiver.clone(),
            server.clone(),
            slots.clone(),
            bytes.clone(),
        );
        Box::pin(async move {
            if !conn.is_active_access() {
                conn.close();
                return;
            }
            let mut buf = partial.lock().await;
            if buf.len().saturating_add(msg.data.len()) > MAX_CONTROL_FRAME_BYTES {
                *buf = Vec::new();
                conn.close();
                return;
            }
            buf.extend_from_slice(&msg.data);
            if !msg.is_string {
                return;
            }
            let raw = std::mem::take(&mut *buf);
            drop(buf);
            let Ok(frame) = String::from_utf8(raw) else {
                conn.close();
                return;
            };
            let reserve = async {
                let count = slots.acquire_owned().await?;
                let weight = bytes.acquire_many_owned(frame.len() as u32).await?;
                Ok::<_, tokio::sync::AcquireError>((count, weight))
            };
            let mut stop = conn.closed_signal();
            let admission = tokio::select! {
                biased;
                _=stop.wait_for(|s|*s)=>return,
                result=timeout(DEADLINE,reserve)=>result,
            };
            let Ok(Ok(permit)) = admission else {
                conn.close();
                return;
            };
            tokio::spawn(async move {
                let _permit = permit;
                server.dispatch_text(&conn, &frame).await;
            });
        })
    }));
    dc.on_close(Box::new(move || {
        conn.close();
        Box::pin(async {})
    }));
}
