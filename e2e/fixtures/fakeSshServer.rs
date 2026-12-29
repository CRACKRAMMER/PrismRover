//! Ephemeral SSH peer. Only accepts its own disposable Ed25519 key and
//! never executes commands. Its single response distinguishes a real remote
//! terminal from a local shell with a misleading title.
use russh::{
    keys::{
        ssh_key::{HashAlg, LineEnding},
        Algorithm, PrivateKey, PublicKey,
    },
    server::{self, Msg, Session},
    Channel, ChannelId, CryptoVec, Pty,
};
use std::{io::Write, sync::Arc, time::Duration};

struct Fixture {
    client: PublicKey,
    bytes: Vec<u8>,
}
fn finish(session: &mut Session, id: ChannelId, status: u32) -> Result<(), russh::Error> {
    session.eof(id)?;
    session.exit_status_request(id, status)?;
    session.close(id)
}
impl server::Handler for Fixture {
    type Error = russh::Error;
    async fn auth_publickey(
        &mut self,
        user: &str,
        key: &PublicKey,
    ) -> Result<server::Auth, Self::Error> {
        eprintln!("authentication");
        Ok(if user == "tester" && key == &self.client {
            server::Auth::Accept
        } else {
            server::Auth::reject()
        })
    }
    async fn channel_open_session(
        &mut self,
        _: Channel<Msg>,
        _: &mut Session,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }
    async fn exec_request(
        &mut self,
        id: ChannelId,
        cmd: &[u8],
        s: &mut Session,
    ) -> Result<(), Self::Error> {
        s.channel_success(id)?;
        if cmd != b"uname -s && uname -m" {
            return finish(s, id, 21);
        }
        s.data(id, CryptoVec::from_slice(b"Linux\nx86_64\n"))?;
        finish(s, id, 0)
    }
    #[allow(clippy::too_many_arguments)]
    async fn pty_request(
        &mut self,
        id: ChannelId,
        _: &str,
        _: u32,
        _: u32,
        _: u32,
        _: u32,
        _: &[(Pty, u32)],
        s: &mut Session,
    ) -> Result<(), Self::Error> {
        s.channel_success(id)
    }
    async fn shell_request(&mut self, id: ChannelId, s: &mut Session) -> Result<(), Self::Error> {
        s.channel_success(id)?;
        s.data(id, CryptoVec::from_slice(b"REMOTE READY\r\n"))
    }
    async fn data(
        &mut self,
        id: ChannelId,
        data: &[u8],
        s: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.bytes.len() + data.len() > 512 {
            return finish(s, id, 100);
        }
        self.bytes.extend(data);
        if self.bytes == b"remote-proof\r" {
            self.bytes.clear();
            s.data(id, CryptoVec::from_slice(b"RECEIVED ON SSH\r\n"))?;
        } else if self.bytes == b"logout\r" {
            self.bytes.clear();
            return finish(s, id, 0);
        } else if self.bytes == b"exit\r" {
            self.bytes.clear();
            return finish(s, id, 17);
        }
        Ok(())
    }
}
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let key = || PrivateKey::random(&mut rand::rngs::OsRng, Algorithm::Ed25519);
    let host = key()?;
    let fingerprint = host.public_key().fingerprint(HashAlg::Sha256).to_string();
    let user = key()?;
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut identity = options
        .create_new(true)
        .write(true)
        .open("test_ssh_identity")?;
    identity.write_all(user.to_openssh(LineEnding::LF)?.as_bytes())?;
    let cfg = Arc::new(server::Config {
        keys: vec![host],
        auth_rejection_time: Duration::ZERO,
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    println!(
        "{}",
        serde_json::json!({"port":listener.local_addr()?.port(),"fingerprint":fingerprint})
    );
    std::io::stdout().flush()?;
    loop {
        let (socket, _) = listener.accept().await?;
        let fixture = Fixture {
            client: user.public_key().clone(),
            bytes: vec![],
        };
        let conf = cfg.clone();
        tokio::spawn(async move {
            if let Ok(connection) = server::run_stream(conf, socket, fixture).await {
                let _ = connection.await;
            }
        });
    }
}
