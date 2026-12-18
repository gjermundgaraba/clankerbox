use bytes::Bytes;
use h2::{RecvStream, server::SendResponse};
use http::{Method, Request, StatusCode};
use std::env;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::ExitCode;

mod command;
mod exec;
mod file;
mod mux;
mod session;
mod supervisor;
mod tcp;
mod terminal;
mod worker;
pub use session::{CHUNK, Cleanup, accept, finish, refuse, write};

const MAX_IDENTITY: usize = 62;
const BUILD: &str = env!("CLANKERBOX_VERSION");

pub async fn handle(request: Request<RecvStream>, reply: SendResponse<Bytes>) -> Cleanup {
    if request.method() == Method::CONNECT {
        let _ = tcp::connect(request, reply).await;
        return Cleanup::Confirmed;
    }
    let launcher = match request.uri().path() {
        "/exec" => return exec::handle(request, reply).await,
        "/upload" => "--upload",
        "/download" => "--download",
        "/terminal" => "--terminal",
        _ => {
            let _ = refuse(reply, StatusCode::NOT_FOUND);
            return Cleanup::Confirmed;
        }
    };
    worker::handle(request, reply, launcher).await
}

fn random_id() -> io::Result<String> {
    let mut random = [0; 16];
    File::open("/dev/urandom")?.read_exact(&mut random)?;
    Ok(format!("{:032x}", u128::from_ne_bytes(random)))
}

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

fn one_shot(launcher: &std::ffi::OsStr, arg: Option<std::ffi::OsString>) -> ExitCode {
    let Ok((_, output)) = authorize() else {
        return ExitCode::FAILURE;
    };
    if launcher == "--end" {
        let _ = command::end().stderr(output).exec();
        return ExitCode::FAILURE;
    }
    let Some(mark) = arg
        .as_ref()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_prefix("CLANKERBOX_EXEC="))
        .filter(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    else {
        return ExitCode::FAILURE;
    };
    if launcher == "--run"
        && let Some(options) = command::Options::read()
    {
        let root = env::var("CLANKERBOX_ROOT").unwrap_or_default();
        if Path::new(&format!("{root}/var/run/clankerbox-ended/{mark}")).exists() {
            return ExitCode::from(143);
        }
        command::launch(options, Some((mark, output)));
    }
    ExitCode::FAILURE
}

pub fn run<F>(handle: impl Fn(Request<RecvStream>, SendResponse<Bytes>) -> F) -> ExitCode
where
    F: Future<Output = Cleanup> + Send + 'static,
{
    let mut command = env::args_os().skip(1);
    if let Some(launcher) = command.next() {
        if launcher == "--upload" || launcher == "--download" {
            return worker::exit(file::transfer(launcher == "--upload"));
        }
        if launcher == "--terminal" {
            return worker::exit(terminal::start());
        }
        if launcher == "--supervise" {
            return supervisor::inherited()
                .and_then(supervisor::supervise)
                .unwrap_or(ExitCode::FAILURE);
        }
        if launcher == "--launch" {
            let _ = supervisor::inherited().and_then(supervisor::launch);
            return ExitCode::FAILURE;
        }
        return one_shot(&launcher, command.next());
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
