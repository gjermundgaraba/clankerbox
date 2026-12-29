mod held;

use crate::{
    account::Account,
    mux,
    mux::read,
    worker::{self, Failure, INVALID, UNAVAILABLE, UNKNOWN, USER},
};
use proto::{
    FrameType as Kind, Header, Limits, Open, Request, decode_object, encode_frame,
    encode_json_frame,
};
use serde::Deserialize;
use serde_json::Value;
use std::{
    cell::Cell,
    fs::File,
    io,
    os::{
        fd::{AsFd, OwnedFd},
        unix::net::UnixStream as Socket,
    },
};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt, Interest},
    net::unix::pipe::{Receiver, Sender},
};

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Access {
    Watch,
    Interact,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Options {
    Control {
        #[serde(default, deserialize_with = "crate::account::username")]
        user: Option<String>,
        method: String,
        params: Value,
    },
    Attach {
        #[serde(default, deserialize_with = "crate::account::username")]
        user: Option<String>,
        access: Access,
        session: String,
    },
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Operation {
    Terminal(Options),
    Held(held::Request),
}

fn pipe(fd: impl AsFd) -> Result<OwnedFd, Failure> {
    fd.as_fd().try_clone_to_owned().map_err(|_| UNAVAILABLE)
}

pub fn start() -> Result<(), Failure> {
    let mut input = File::from(pipe(io::stdin())?);
    let mut buffer = vec![0; Limits::default().control_body as usize];
    let mut options =
        match decode_object(worker::frame(&mut input, &mut buffer)?).map_err(|_| INVALID)? {
            Operation::Terminal(options) => options,
            Operation::Held(request) => return held::start(request, input),
        };
    let (user, launch) = match &mut options {
        Options::Control {
            user,
            method,
            params,
        } => match method.as_str() {
            "run" => (user.take(), Some(params)),
            "inspect" | "wait" | "read" | "record" | "follow" | "send" | "stop" => {
                (user.take(), None)
            }
            _ => return Err(INVALID),
        },
        Options::Attach { user, .. } => (user.take(), None),
    };
    let account = Account::resolve(user).ok_or(USER)?;
    let socket = mux::connect(&account, launch)?;
    exchange(socket, input, options)
}

#[tokio::main(flavor = "current_thread")]
async fn exchange(socket: Socket, input: File, options: Options) -> Result<(), Failure> {
    let mut input = Receiver::from_file(input).map_err(|_| UNAVAILABLE)?;
    let mut output = Sender::from_owned_fd(pipe(io::stdout())?).map_err(|_| UNAVAILABLE)?;
    let hello = match &options {
        Options::Control { .. } => None,
        Options::Attach { .. } => {
            let (header, body) = read(&mut input).await?;
            if header.frame_type != Kind::Hello {
                return Err(INVALID);
            }
            Some(decode_object(&body).map_err(|_| INVALID)?)
        }
    };
    let (mut socket, mut welcome) = mux::open(socket, hello).await?;
    match options {
        Options::Control { method, params, .. } => {
            let body = tokio::select! {
                _ = output.ready(Interest::ERROR) => return Err(UNKNOWN),
                reply = control(&mut socket, &welcome, method, params) => reply?,
            };
            output.write_all(&body).await.map_err(|_| UNKNOWN)
        }
        Options::Attach {
            session, access, ..
        } => {
            welcome.capabilities.push("session-scoped".into());
            output
                .write_all(&encode_json_frame(Kind::Welcome, 0, &welcome))
                .await
                .map_err(|_| UNKNOWN)?;
            let gate = Gate {
                session,
                access,
                channel: Cell::new(Channel::Idle),
            };
            let (reader, writer) = socket.split();
            tokio::select! {
                result = relay(input, writer, |h, b| gate.viewer(h, b)) => result,
                result = relay(reader, output, |h, b| gate.server(h, b)) => result,
            }
        }
    }
}

async fn control(
    socket: &mut tokio::net::UnixStream,
    welcome: &proto::Welcome,
    method: String,
    params: Value,
) -> Result<Vec<u8>, Failure> {
    let request = encode_json_frame(
        Kind::Request,
        0,
        &Request {
            id: 1,
            method,
            params,
        },
    );
    if request.len() - proto::HEADER_LEN > welcome.limits.control_body as usize {
        return Err(INVALID);
    }
    socket.write_all(&request).await.map_err(|_| UNKNOWN)?;
    let (header, body) = read(socket).await.map_err(|_| UNKNOWN)?;
    if header.channel != 0 || !matches!(header.frame_type, Kind::Reply | Kind::Error) {
        return Err(UNKNOWN);
    }
    Ok(body)
}

async fn relay(
    mut input: impl AsyncRead + Unpin,
    mut output: impl AsyncWrite + Unpin,
    frame: impl Fn(Header, &[u8]) -> Result<Vec<u8>, Failure>,
) -> Result<(), Failure> {
    loop {
        let (header, body) = read(&mut input).await?;
        let bytes = frame(header, &body)?;
        output.write_all(&bytes).await.map_err(|_| UNKNOWN)?;
    }
}

#[derive(Clone, Copy)]
enum Channel {
    Idle,
    ReadOnly(u32),
    Opening(u32),
    Writable(u32),
    Closing,
}

struct Gate {
    session: String,
    access: Access,
    channel: Cell<Channel>,
}

impl Gate {
    fn viewer(&self, header: Header, body: &[u8]) -> Result<Vec<u8>, Failure> {
        use Channel::*;
        let id = header.channel;
        match (header.frame_type, self.channel.get()) {
            (Kind::Open, Idle) => {
                let mut open: Open = decode_object(body).map_err(|_| INVALID)?;
                if open.session != self.session {
                    return Err(INVALID);
                }
                if matches!(self.access, Access::Watch) {
                    open.read_only = true;
                    open.viewport = None;
                    open.profile = None;
                }
                self.channel.set(if open.read_only {
                    ReadOnly(id)
                } else {
                    Opening(id)
                });
                return Ok(encode_json_frame(Kind::Open, id, &open));
            }
            (Kind::Close, ReadOnly(c) | Opening(c) | Writable(c)) if id == c && body.is_empty() => {
                self.channel.set(Closing)
            }
            (Kind::Input | Kind::Viewport, Opening(c) | Writable(c)) if id == c => (),
            (Kind::Request, state) => {
                let Request { method, params, .. } =
                    decode_object::<Request>(body).map_err(|_| INVALID)?;
                let fields = params.as_object().map_or(0, |p| p.len());
                let allowed = match method.as_str() {
                    "inspect" => fields == 1,
                    "send" => {
                        matches!(state, Writable(_))
                            && params["paste"] == true
                            && params["data"].is_string()
                            && fields == 3
                    }
                    _ => false,
                };
                if !allowed || params["session"] != self.session {
                    return Err(INVALID);
                }
            }
            _ => return Err(INVALID),
        }
        Ok(encode_frame(header.frame_type, id, body))
    }

    fn server(&self, header: Header, body: &[u8]) -> Result<Vec<u8>, Failure> {
        match (header.frame_type, self.channel.get()) {
            (Kind::Attached, Channel::Opening(id)) if header.channel == id => {
                self.channel.set(Channel::Writable(id))
            }
            (Kind::Closed, _) => self.channel.set(Channel::Idle),
            (Kind::Error, _) if header.channel != 0 => {
                let error: proto::ErrorMessage = decode_object(body).map_err(|_| UNKNOWN)?;
                if !proto::KEEPS_ATTACHMENT.contains(&error.code) {
                    self.channel.set(Channel::Idle);
                }
            }
            _ => (),
        }
        Ok(encode_frame(header.frame_type, header.channel, body))
    }
}
