use crate::{
    account::Account,
    worker::{Failure, INVALID, UNAVAILABLE, UNKNOWN, USER, VERSION},
};
use proto::{FrameType as Kind, Header, Hello, Limits, Welcome, decode_object, encode_json_frame};
use serde_json::Value;
use std::{
    env,
    fs::DirBuilder,
    io::{self, ErrorKind},
    os::unix::{
        fs::{DirBuilderExt, MetadataExt, chown},
        net::UnixStream,
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::UnixStream as Stream,
    time::timeout,
};

fn prepare(dir: &Path, uid: libc::uid_t) -> io::Result<()> {
    match DirBuilder::new().mode(0o700).create(dir) {
        Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
        result => result?,
    }
    if dir.metadata()?.uid() != uid {
        chown(dir, Some(uid), None)?;
    }
    Ok(())
}

fn detach(server: &mut Command) -> io::Result<()> {
    server
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        server.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            // smolvm ends descendants and holders of the bridge pipes on disconnect.
            match libc::fork() {
                -1 => Err(io::Error::last_os_error()),
                0 => Ok(()),
                _ => libc::_exit(0),
            }
        });
    }
    server.status()?;
    Ok(())
}

fn program(params: &mut Value, home: &Path) -> Result<(), Failure> {
    if !params["interactive"].is_boolean() {
        return Err(INVALID);
    }
    let mut run: proto::RunParams = serde_json::from_value(params.take()).map_err(|_| INVALID)?;
    if let Some(cwd) = &mut run.cwd {
        *cwd = home
            .join(&*cwd)
            .into_os_string()
            .into_string()
            .map_err(|_| USER)?;
    }
    run.env
        .get_or_insert_default()
        .entry("XDG_STATE_HOME".into())
        .or_default();
    *params = serde_json::to_value(run).map_err(|_| INVALID)?;
    Ok(())
}

pub fn base() -> PathBuf {
    let root = env::var_os("CLANKERBOX_ROOT").unwrap_or_default();
    Path::new("/").join(root).join("var/lib/clankerbox")
}

pub fn socket(uid: libc::uid_t) -> PathBuf {
    base().join(format!("terminals-{uid}/s"))
}

pub fn connect(account: &Account, launch: Option<&mut Value>) -> Result<UnixStream, Failure> {
    let mut server = Command::new(base().join("clankermux"));
    server
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    account.configure(&mut server);
    if let Some(params) = launch {
        program(params, &account.home)?;
    }
    let socket = socket(account.uid);
    let dir = socket.parent().unwrap();
    prepare(dir, account.uid).map_err(|_| UNAVAILABLE)?;
    account.enter().ok_or(USER)?;
    match UnixStream::connect(&socket) {
        Ok(stream) => return Ok(stream),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => (),
        Err(_) => return Err(UNAVAILABLE),
    }
    server
        .current_dir(dir)
        .env("XDG_STATE_HOME", dir)
        .args(["serve", "--socket"])
        .arg(&socket)
        .arg("--log-dir")
        .arg(dir.join("log"));
    detach(&mut server).map_err(|_| UNAVAILABLE)?;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(stream) = UnixStream::connect(&socket) {
            return Ok(stream);
        }
        thread::sleep(Duration::from_millis(20));
    }
    Err(UNAVAILABLE)
}

pub async fn read(input: &mut (impl AsyncRead + Unpin)) -> Result<(Header, Vec<u8>), Failure> {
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

async fn handshake(socket: &mut Stream, hello: Hello) -> Result<Welcome, Failure> {
    socket
        .write_all(&encode_json_frame(Kind::Hello, 0, &hello))
        .await
        .map_err(|_| UNAVAILABLE)?;
    let (header, body) = read(socket).await.map_err(|_| UNAVAILABLE)?;
    if header.frame_type != Kind::Welcome {
        return Err(VERSION);
    }
    let welcome: Welcome = decode_object(&body).map_err(|_| VERSION)?;
    if welcome.version != proto::VERSION
        || welcome.server.version != include_str!("../clankermux.version").trim()
    {
        return Err(VERSION);
    }
    Ok(welcome)
}

pub async fn open(socket: UnixStream, hello: Option<Hello>) -> Result<(Stream, Welcome), Failure> {
    socket.set_nonblocking(true).map_err(|_| UNAVAILABLE)?;
    let mut socket = Stream::from_std(socket).map_err(|_| UNAVAILABLE)?;
    let hello = hello.unwrap_or_else(|| Hello {
        version: proto::VERSION,
        client: proto::ClientPeer {
            name: "clankerbox".into(),
            version: crate::BUILD.into(),
        },
        engine: None,
        capabilities: vec![],
    });
    let welcome = timeout(
        Duration::from_millis(Limits::default().hello_timeout),
        handshake(&mut socket, hello),
    )
    .await
    .map_err(|_| UNAVAILABLE)??;
    Ok((socket, welcome))
}

#[tokio::main(flavor = "current_thread")]
pub async fn verify(socket: UnixStream) -> Result<(), Failure> {
    open(socket, None).await.map(|_| ())
}
