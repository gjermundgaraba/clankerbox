use crate::{CHUNK, Cleanup, accept, command, random_id, session, write};
use bytes::Bytes;
use h2::{Reason, RecvStream, SendStream, server::SendResponse};
use http::{HeaderValue, Request};
use serde::Deserialize;
use std::{
    env,
    fs::{self, File},
    future::poll_fn,
    io::{self, ErrorKind, Read, Write},
    os::{
        fd::{AsFd, IntoRawFd},
        unix::fs::OpenOptionsExt,
    },
    path::Path,
    process::{ExitCode, Stdio},
};
use tokio::{
    io::AsyncReadExt,
    process::{Child, ChildStdout, Command},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Options {
    path: String,
    #[serde(default, deserialize_with = "command::username")]
    user: Option<String>,
}

#[derive(PartialEq, Eq)]
struct Failure(u8);

const INVALID: Failure = Failure(1);
const USER: Failure = Failure(2);
const NOT_FOUND: Failure = Failure(3);
const PERMISSION: Failure = Failure(4);
const NOT_FILE: Failure = Failure(5);
const IO: Failure = Failure(6);

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            ErrorKind::NotFound => NOT_FOUND,
            ErrorKind::PermissionDenied => PERMISSION,
            ErrorKind::IsADirectory | ErrorKind::NotADirectory => NOT_FILE,
            _ => IO,
        }
    }
}

fn frame<'a>(input: &mut impl Read, buffer: &'a mut [u8]) -> Result<&'a [u8], Failure> {
    let mut size = [0; 4];
    input.read_exact(&mut size).map_err(|_| INVALID)?;
    let bytes = buffer
        .get_mut(..u32::from_be_bytes(size) as usize)
        .ok_or(INVALID)?;
    input.read_exact(bytes).map_err(|_| INVALID)?;
    Ok(bytes)
}

fn regular(info: &fs::Metadata) -> Result<(), Failure> {
    info.is_file().then_some(()).ok_or(NOT_FILE)
}

fn upload(path: &Path, input: &mut impl Read, buffer: &mut [u8]) -> Result<(), Failure> {
    match path.symlink_metadata() {
        Ok(info) => regular(&info)?,
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let stage = path.with_file_name(format!(".clankerbox-{}", random_id()?));
    let mut file = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&stage)?;
    let publish = || {
        loop {
            let bytes = frame(input, buffer)?;
            if bytes.is_empty() {
                break;
            }
            file.write_all(bytes)?;
        }
        if unsafe { libc::close(file.into_raw_fd()) } != 0 {
            return Err(IO);
        }
        fs::rename(&stage, path)?;
        Ok(())
    };
    let result = publish();
    if result.is_err() {
        let _ = fs::remove_file(stage);
    }
    result
}

fn download(path: &Path) -> Result<(), Failure> {
    regular(&path.metadata()?)?;
    let mut file = File::options()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path)?;
    let info = file.metadata()?;
    regular(&info)?;
    let mut output = File::from(io::stdout().as_fd().try_clone_to_owned()?);
    if io::copy(&mut file, &mut output)? < info.len() {
        return Err(IO);
    }
    Ok(())
}

fn transfer(uploading: bool) -> Result<(), Failure> {
    let mut input = io::stdin().lock();
    let mut buffer = [0; CHUNK];
    let bytes = frame(&mut input, &mut buffer)?;
    if !bytes.trim_ascii_start().starts_with(b"{") {
        return Err(INVALID);
    }
    let options: Options = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    let path = Path::new(&options.path);
    if !path.is_absolute() || options.path.contains('\0') {
        return Err(INVALID);
    }
    command::identify(options.user, None).ok_or(USER)?;
    if uploading {
        upload(path, &mut input, &mut buffer)
    } else {
        if input.read(&mut buffer)? != 0 {
            return Err(INVALID);
        }
        download(path)
    }
}

pub fn worker(uploading: bool) -> ExitCode {
    match transfer(uploading) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => ExitCode::from(error.0),
    }
}

fn start(launcher: &str) -> io::Result<Child> {
    Command::new(env::current_exe()?)
        .arg(launcher)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
}

async fn drain(mut pipe: ChildStdout, output: &mut SendStream<Bytes>) -> Result<(), h2::Error> {
    let mut buffer = [0; CHUNK];
    loop {
        let n = tokio::select! {
            reset = poll_fn(|cx| output.poll_reset(cx)) => return Err(reset?.into()),
            n = pipe.read(&mut buffer) => n.map_err(|_| Reason::INTERNAL_ERROR)?,
        };
        if n == 0 {
            return Ok(());
        }
        write(output, Bytes::copy_from_slice(&buffer[..n])).await?;
    }
}

fn failed(mut output: SendStream<Bytes>, error: Failure) {
    let reason = match error {
        INVALID => "invalid",
        USER => "user",
        NOT_FOUND => "not-found",
        PERMISSION => "permission",
        NOT_FILE => "not-file",
        IO => "io",
        _ => return,
    };
    let mut trailers = session::outcome(false);
    trailers.insert("x-reason", HeaderValue::from_static(reason));
    let _ = output.send_trailers(trailers);
}

pub async fn handle(
    request: Request<RecvStream>,
    reply: SendResponse<Bytes>,
    launcher: &str,
) -> Cleanup {
    let Ok(mut output) = accept(reply) else {
        return Cleanup::Confirmed;
    };
    let Ok(mut worker) = start(launcher) else {
        failed(output, IO);
        return Cleanup::Confirmed;
    };
    let input = worker.stdin.take().unwrap();
    let stdout = worker.stdout.take().unwrap();
    let result = tokio::select! {
        Err(error) = session::feed(request.into_body(), input, Bytes::new()) => Err(error),
        result = drain(stdout, &mut output) => result,
    };
    let Ok(status) = worker.wait().await else {
        return Cleanup::Unconfirmed;
    };
    if result.is_ok()
        && let Some(code) = status.code()
    {
        if code == 0 {
            let _ = session::finish(output, true);
        } else {
            failed(output, Failure(code as u8));
        }
    }
    Cleanup::Confirmed
}
