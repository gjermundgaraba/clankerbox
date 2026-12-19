use serde::Deserialize;
use std::{
    collections::BTreeMap,
    env, fs, io,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, ExitCode},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    net::UnixListener,
    time::timeout,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    argv: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
}

pub fn address(socket: &Path, session: &str) -> io::Result<PathBuf> {
    if session.len() != 36 || !session.bytes().all(|c| c == b'-' || c.is_ascii_hexdigit()) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(socket.with_file_name(session))
}

async fn receive() -> io::Result<Target> {
    let socket = env::var_os("CLANKERMUX_SOCKET").ok_or(io::ErrorKind::InvalidInput)?;
    let session = env::var("CLANKERMUX_SESSION").map_err(|_| io::ErrorKind::InvalidInput)?;
    let path = address(Path::new(&socket), &session)?;
    let listener = UnixListener::bind(&path)?;
    let accepted = timeout(Duration::from_secs(5), listener.accept()).await;
    fs::remove_file(path)?;
    let (mut peer, _) = accepted??;
    if peer.peer_cred()?.uid() != unsafe { libc::geteuid() } {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(proto::decode_object(&frame(&mut peer).await?)?)
}

pub async fn frame(source: &mut (impl AsyncRead + Unpin)) -> io::Result<Vec<u8>> {
    let length = source.read_u32().await?;
    if u64::from(length) > proto::Limits::default().control_body {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = vec![0; length as usize];
    source.read_exact(&mut bytes).await?;
    Ok(bytes)
}

#[tokio::main(flavor = "current_thread")]
pub async fn run() -> ExitCode {
    let Ok(Ok(mut target)) = timeout(Duration::from_secs(120), receive()).await else {
        return ExitCode::FAILURE;
    };
    let Some((program, args)) = target.argv.split_first() else {
        return ExitCode::FAILURE;
    };
    target.env.remove("CLANKERMUX_SESSION");
    target.env.remove("CLANKERMUX_SOCKET");
    let error = Command::new(program).args(args).envs(target.env).exec();
    if error.kind() == io::ErrorKind::NotFound {
        eprintln!("clankerbox: program not found");
        ExitCode::from(127)
    } else {
        eprintln!("clankerbox: could not execute program");
        ExitCode::from(126)
    }
}
