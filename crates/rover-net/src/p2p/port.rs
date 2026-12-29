//! Keep both halves of a TCP tunnel in one cancellation scope. A quiet
//! upstream must not keep a socket alive after demotion, removal, or DC close.
use super::{ClientRole, DataChannelMessage, PortResolver, RTCDataChannel};
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch, Semaphore};
use tokio::time::{sleep, timeout};

pub(super) async fn attach(
    dc: Arc<RTCDataChannel>,
    role: ClientRole,
    id: String,
    resolve: PortResolver,
    slots: Arc<Semaphore>,
) {
    let Some(target) = resolve(&id)
        .and_then(|address| address.parse::<SocketAddr>().ok())
        .filter(|a| a.ip().is_loopback() && a.port() != 0)
    else {
        let _ = dc.close().await;
        return;
    };
    let Ok(permit) = slots.try_acquire_owned() else {
        let _ = dc.close().await;
        return;
    };
    let (data, mut pending) = mpsc::channel(16);
    let (stop, mut stopped) = watch::channel(false);
    let overflow = stop.clone();
    dc.on_message(Box::new(move |msg: DataChannelMessage| {
        if msg.data.len() > 64 * 1024 || data.try_send(msg.data).is_err() {
            let _ = overflow.send(true);
        }
        Box::pin(async {})
    }));
    dc.on_close(Box::new(move || {
        let _ = stop.send(true);
        Box::pin(async {})
    }));
    tokio::spawn(async move {
        let _permit = permit;
        let allowed = || {
            matches!(&role,ClientRole::Paired{role,..} if role()=="control")
                && resolve(&id).and_then(|v| v.parse().ok()) == Some(target)
        };
        let transfer = async {
            if !allowed() {
                return;
            }
            let Ok(Ok(stream)) = timeout(Duration::from_secs(5), TcpStream::connect(target)).await
            else {
                return;
            };
            let (mut reader, mut writer) = stream.into_split();
            let inbound = async {
                while let Some(data) = pending.recv().await {
                    if !allowed() || writer.write_all(&data).await.is_err() {
                        break;
                    }
                }
            };
            let outbound = async {
                let mut buf = [0u8; 16 * 1024];
                while let Ok(count) = reader.read(&mut buf).await {
                    if count == 0 || !allowed() {
                        break;
                    }
                    while dc.buffered_amount().await > 512 * 1024 {
                        sleep(Duration::from_millis(16)).await;
                    }
                    if !allowed()
                        || dc
                            .send(&bytes::Bytes::copy_from_slice(&buf[..count]))
                            .await
                            .is_err()
                    {
                        break;
                    }
                }
            };
            tokio::select! {_ = inbound=>(),_ = outbound=>()}
        };
        let revoked = async {
            loop {
                sleep(Duration::from_millis(400)).await;
                if !allowed() {
                    break;
                }
            }
        };
        tokio::select! {
            biased;
            _=stopped.changed()=>(),
            _=revoked=>(),
            _=transfer=>(),
        }
        let _ = timeout(Duration::from_secs(2), dc.close()).await;
    });
}
