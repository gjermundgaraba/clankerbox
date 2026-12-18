use crate::{CHUNK, Cleanup, accept, session, write};
use bytes::Bytes;
use h2::{Reason, RecvStream, SendStream, server::SendResponse};
use http::{HeaderValue, Request};
use std::{
    env,
    future::poll_fn,
    io::{self, Read},
    process::{ExitCode, Stdio},
};
use tokio::{
    io::AsyncReadExt,
    process::{Child, ChildStdout, Command},
};

#[derive(PartialEq, Eq)]
pub struct Failure(u8);

pub const INVALID: Failure = Failure(1);
pub const USER: Failure = Failure(2);
pub const NOT_FOUND: Failure = Failure(3);
pub const PERMISSION: Failure = Failure(4);
pub const NOT_FILE: Failure = Failure(5);
pub const IO: Failure = Failure(6);
pub const UNAVAILABLE: Failure = Failure(7);
pub const VERSION: Failure = Failure(8);
pub const UNKNOWN: Failure = Failure(255);

pub fn exit(result: Result<(), Failure>) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => ExitCode::from(error.0),
    }
}

pub fn frame<'a>(input: &mut impl Read, buffer: &'a mut [u8]) -> Result<&'a [u8], Failure> {
    let mut size = [0; 4];
    input.read_exact(&mut size).map_err(|_| INVALID)?;
    let bytes = buffer
        .get_mut(..u32::from_be_bytes(size) as usize)
        .ok_or(INVALID)?;
    input.read_exact(bytes).map_err(|_| INVALID)?;
    Ok(bytes)
}

fn start(launcher: &str, terminal: bool) -> io::Result<Child> {
    Command::new(env::current_exe()?)
        .arg(launcher)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(if terminal {
            Stdio::null()
        } else {
            Stdio::inherit()
        })
        .kill_on_drop(terminal)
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
        UNAVAILABLE => "unavailable",
        VERSION => "version",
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
    let terminal = launcher == "--terminal";
    let Ok(mut worker) = start(launcher, terminal) else {
        failed(output, if terminal { UNAVAILABLE } else { IO });
        return Cleanup::Confirmed;
    };
    let input = worker.stdin.take().unwrap();
    let stdout = worker.stdout.take().unwrap();
    let result = tokio::select! {
        Err(error) = session::feed(request.into_body(), input, Bytes::new()) => Err(error),
        result = drain(stdout, &mut output) => result,
    };
    if terminal && result.is_err() {
        let _ = worker.start_kill();
    }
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
