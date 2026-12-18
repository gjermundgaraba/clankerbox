use crate::{
    command, mux,
    worker::{self, Failure, INVALID, UNAVAILABLE, UNKNOWN, USER, VERSION},
};
use proto::{
    FrameType as Kind, Header, Hello, Limits, Open, Request, Welcome, decode_object, encode_frame,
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
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, Interest},
    net::{
        UnixStream,
        unix::pipe::{Receiver, Sender},
    },
    time::timeout,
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
        #[serde(default, deserialize_with = "command::username")]
        user: Option<String>,
        method: String,
        params: Value,
    },
    Attach {
        #[serde(default, deserialize_with = "command::username")]
        user: Option<String>,
        access: Access,
        session: String,
    },
}

fn pipe(fd: impl AsFd) -> Result<OwnedFd, Failure> {
    fd.as_fd().try_clone_to_owned().map_err(|_| UNAVAILABLE)
}

pub fn start() -> Result<(), Failure> {
    let mut input = File::from(pipe(io::stdin())?);
    let mut buffer = vec![0; Limits::default().control_body as usize];
    let mut options: Options =
        decode_object(worker::frame(&mut input, &mut buffer)?).map_err(|_| INVALID)?;
    let user = match &mut options {
        Options::Control {
            user,
            method,
            params,
        } => {
            match method.as_str() {
                "run" if params["interactive"] == true => (),
                "inspect" | "follow" | "send" | "stop" => (),
                _ => return Err(INVALID),
            }
            user.take()
        }
        Options::Attach { user, .. } => user.take(),
    };
    let socket =
        mux::connect(user).map_err(|reason| if reason == "user" { USER } else { UNAVAILABLE })?;
    exchange(socket, input, options)
}

async fn read(input: &mut (impl AsyncRead + Unpin)) -> Result<(Header, Vec<u8>), Failure> {
    let mut header = [0; proto::HEADER_LEN];
    input.read_exact(&mut header).await.map_err(|_| UNKNOWN)?;
    let header = proto::parse_header(&header, Limits::default().max_frame).map_err(|_| INVALID)?;
    if !header.frame_type.allowed_on(header.channel)
        || (!header.frame_type.is_server()
            && header.frame_type.is_json()
            && u64::from(header.length) > Limits::default().control_body)
    {
        return Err(INVALID);
    }
    let mut body = vec![0; header.length as usize];
    input.read_exact(&mut body).await.map_err(|_| UNKNOWN)?;
    Ok((header, body))
}

async fn handshake(socket: &mut UnixStream, hello: Hello) -> Result<Welcome, Failure> {
    socket
        .write_all(&encode_json_frame(Kind::Hello, 0, &hello))
        .await
        .map_err(|_| UNAVAILABLE)?;
    let (header, body) = read(socket).await.map_err(|_| UNAVAILABLE)?;
    if header.frame_type != Kind::Welcome {
        return Err(VERSION);
    }
    let welcome: Welcome = decode_object(&body).map_err(|_| VERSION)?;
    if welcome.version != proto::VERSION || welcome.server.version != "0.11.0" {
        return Err(VERSION);
    }
    Ok(welcome)
}

#[tokio::main(flavor = "current_thread")]
async fn exchange(socket: Socket, input: File, options: Options) -> Result<(), Failure> {
    socket.set_nonblocking(true).map_err(|_| UNAVAILABLE)?;
    let mut socket = UnixStream::from_std(socket).map_err(|_| UNAVAILABLE)?;
    let mut input = Receiver::from_file(input).map_err(|_| UNAVAILABLE)?;
    let mut output = Sender::from_owned_fd(pipe(io::stdout())?).map_err(|_| UNAVAILABLE)?;
    let hello = match &options {
        Options::Control { .. } => Hello {
            version: proto::VERSION,
            client: proto::ClientPeer {
                name: "clankerbox".into(),
                version: crate::BUILD.into(),
            },
            engine: None,
            capabilities: vec![],
        },
        Options::Attach { .. } => {
            let (header, body) = read(&mut input).await?;
            if header.frame_type != Kind::Hello {
                return Err(INVALID);
            }
            decode_object(&body).map_err(|_| INVALID)?
        }
    };
    let mut welcome = timeout(
        Duration::from_millis(Limits::default().hello_timeout),
        handshake(&mut socket, hello),
    )
    .await
    .map_err(|_| UNAVAILABLE)??;
    match options {
        Options::Control { method, params, .. } => {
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
            let (header, body) = tokio::select! {
                _ = output.ready(Interest::ERROR) => return Err(UNKNOWN),
                reply = read(&mut socket) => reply.map_err(|_| UNKNOWN)?,
            };
            if header.channel != 0 || !matches!(header.frame_type, Kind::Reply | Kind::Error) {
                return Err(UNKNOWN);
            }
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
            (Kind::Request, Writable(_)) => {
                let Request { method, params, .. } =
                    decode_object::<Request>(body).map_err(|_| INVALID)?;
                if method != "send"
                    || params["session"] != self.session
                    || params["paste"] != true
                    || !params["data"].is_string()
                    || !params.as_object().is_some_and(|p| p.len() == 3)
                {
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
