use bytes::Bytes;
use h2::{RecvStream, server::SendResponse};
use http::Request;
use std::env;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, ExitCode};

mod command;
mod exec;
mod session;
mod supervisor;
pub use exec::handle;
pub use session::{CHUNK, Cleanup, accept, finish, refuse, write};

const MAX_IDENTITY: usize = 62;
const BUILD: &str = env!("CLANKERBOX_VERSION");

fn identity(path: &Path) -> Option<String> {
    let mut value = String::new();
    File::open(path)
        .ok()?
        .take(MAX_IDENTITY as u64 + 2)
        .read_to_string(&mut value)
        .ok()?;
    if value.ends_with('\n') {
        value.pop();
    }
    if value.len() > MAX_IDENTITY
        || value
            .split('-')
            .any(|part| part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_alphanumeric()))
    {
        return None;
    }
    Some(value)
}

fn local_identity() -> Option<(String, String)> {
    let executable = env::current_exe().ok()?;
    let dir = executable.parent()?;
    Some((
        identity(&dir.join("machine-id"))?,
        identity(&dir.join("instance"))?,
    ))
}

fn authorize() -> io::Result<(File, File)> {
    let mut output = File::from(io::stdout().as_fd().try_clone_to_owned()?);
    let mut input = File::from(io::stdin().as_fd().try_clone_to_owned()?);
    let mut challenge = [0; 33];
    input.read_exact(&mut challenge)?;
    let nonce = &challenge[..32];
    if challenge[32] != b'\n' || !nonce.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(io::ErrorKind::InvalidData.into());
    }

    let nonce = str::from_utf8(nonce).unwrap();
    let Some((machine, instance)) = local_identity() else {
        writeln!(output, "CBX1 {nonce} {BUILD} - -")?;
        return Err(io::ErrorKind::InvalidData.into());
    };
    writeln!(output, "CBX1 {nonce} {BUILD} {machine} {instance}")?;

    let mut start = [0];
    input.read_exact(&mut start)?;
    if start != *b"+" {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok((input, output))
}

pub fn run<F>(handle: impl Fn(Request<RecvStream>, SendResponse<Bytes>) -> F) -> ExitCode
where
    F: Future<Output = Cleanup> + Send + 'static,
{
    let mut command = env::args_os().skip(1);
    if let Some(launcher) = command.next() {
        if launcher == "--supervise" {
            return supervisor::inherited()
                .and_then(supervisor::supervise)
                .unwrap_or(ExitCode::FAILURE);
        }
        if launcher == "--launch" {
            let _ = supervisor::inherited().and_then(supervisor::launch);
            return ExitCode::FAILURE;
        }
        if let Ok((_, output)) = authorize() {
            let _ = Command::new(launcher).args(command).stderr(output).exec();
        }
        return ExitCode::FAILURE;
    }

    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return ExitCode::FAILURE;
    };
    let result = runtime.block_on(session::serve(handle));
    // Dropping the runtime would wait for blocked stdio threads.
    runtime.shutdown_background();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}
