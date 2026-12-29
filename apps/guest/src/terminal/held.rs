use crate::{
    account::Account,
    gate, mux,
    process::{Identity, Watch},
    worker::{Failure, INVALID, UNAVAILABLE, UNKNOWN, USER},
};
use proto::{ErrorCode, ErrorMessage, Reply, Session, Started, Status, Welcome, decode_object};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{self, Write},
    os::unix::net::UnixStream as Socket,
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    net::{UnixStream, unix::pipe::Receiver},
    time::{sleep, timeout},
};

#[derive(Deserialize)]
#[serde(rename_all = "lowercase", deny_unknown_fields)]
pub enum Request {
    Prepare {
        #[serde(default, deserialize_with = "crate::account::username")]
        user: Option<String>,
        cwd: Option<String>,
    },
    Watch {
        uid: u32,
        session: String,
    },
    Observe(Identity),
}

fn report(value: impl Serialize) -> Result<(), Failure> {
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, &value).map_err(|_| UNKNOWN)?;
    writeln!(output).map_err(|_| UNKNOWN)
}

pub fn start(request: Request, input: File) -> Result<(), Failure> {
    let watch = match request {
        Request::Prepare { user, cwd } => {
            let account = Account::resolve(user).ok_or(USER)?;
            let mut params = json!({
                "argv": [mux::base().join("gate")],
                "cwd": cwd,
                "interactive": true,
            });
            let socket = mux::connect(&account, Some(&mut params))?;
            return prepare(socket, params, account.uid, input);
        }
        Request::Watch { uid, session } => {
            Account::by_uid(uid)
                .and_then(|account| account.enter())
                .ok_or(USER)?;
            let socket = Socket::connect(mux::socket(uid)).map_err(|_| UNAVAILABLE)?;
            arm(socket, session)?
        }
        Request::Observe(identity) => {
            let Some(watch) = Watch::open(identity.pid).map_err(|_| UNAVAILABLE)? else {
                return Ok(());
            };
            if watch.identity() != &identity {
                return Ok(());
            }
            watch
        }
    };
    watch.wait().map_err(|_| UNAVAILABLE)
}

struct Supervisor {
    socket: UnixStream,
    welcome: Welcome,
}

impl Supervisor {
    async fn open(socket: Socket) -> Result<Self, Failure> {
        let (socket, welcome) = mux::open(socket, None).await?;
        Ok(Self { socket, welcome })
    }

    async fn call<T: DeserializeOwned>(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<T, Failure> {
        let reply = super::control(&mut self.socket, &self.welcome, method.into(), params).await?;
        match decode_object(&reply) {
            Ok(Reply { id: 1, result }) => Ok(result),
            Ok(_) => Err(UNKNOWN),
            Err(_) => match decode_object(&reply) {
                Ok(ErrorMessage {
                    id: Some(1),
                    code: ErrorCode::InvalidRequest,
                    ..
                }) => Err(INVALID),
                _ => Err(UNAVAILABLE),
            },
        }
    }

    async fn leader(&mut self, session: &str) -> Result<u32, Failure> {
        let live: Session = self.call("inspect", json!({ "session": session })).await?;
        if live.id != session
            || live.status != Status::Running
            || live.argv != [mux::base().join("gate").to_str().ok_or(USER)?]
        {
            return Err(UNAVAILABLE);
        }
        live.pid.ok_or(UNAVAILABLE)
    }
}

#[tokio::main(flavor = "current_thread")]
async fn arm(socket: Socket, session: String) -> Result<Watch, Failure> {
    let mut mux = Supervisor::open(socket).await?;
    let pid = mux.leader(&session).await?;
    let watch = Watch::open(pid)
        .map_err(|_| UNAVAILABLE)?
        .ok_or(UNAVAILABLE)?;
    if pid != mux.leader(&session).await? {
        return Err(UNAVAILABLE);
    }
    report(watch.identity())?;
    Ok(watch)
}

async fn connect(uid: u32, session: &str, pid: u32) -> Result<UnixStream, Failure> {
    let path = gate::address(&mux::socket(uid), session).map_err(|_| INVALID)?;
    loop {
        match UnixStream::connect(&path).await {
            Ok(peer) => {
                let credentials = peer.peer_cred().map_err(|_| UNAVAILABLE)?;
                if credentials.uid() != uid || credentials.pid() != Some(pid as libc::pid_t) {
                    return Err(UNAVAILABLE);
                }
                return Ok(peer);
            }
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) =>
            {
                sleep(Duration::from_millis(10)).await;
            }
            Err(_) => return Err(UNAVAILABLE),
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn prepare(socket: Socket, params: Value, uid: u32, input: File) -> Result<(), Failure> {
    let mut mux = Supervisor::open(socket).await?;
    let Started { session, log } = mux.call("run", params).await?;
    let pid = mux.leader(&session).await?;
    let mut peer = timeout(Duration::from_secs(5), connect(uid, &session, pid))
        .await
        .map_err(|_| UNAVAILABLE)??;
    report(json!({"uid":uid, "session":session, "log":log}))?;
    let mut input = Receiver::from_file(input).map_err(|_| UNAVAILABLE)?;
    let target = tokio::select! {
        target = gate::frame(&mut input) => target.map_err(|_| INVALID)?,
        _ = peer.readable() => return Err(UNAVAILABLE),
    };
    peer.write_u32(target.len() as u32)
        .await
        .map_err(|_| UNKNOWN)?;
    peer.write_all(&target).await.map_err(|_| UNKNOWN)
}
