use std::env;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, ExitCode};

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

fn dispatch() -> io::Result<()> {
    let mut input = File::from(io::stdin().as_fd().try_clone_to_owned()?);
    let mut challenge = [0; 33];
    input.read_exact(&mut challenge)?;
    let nonce = &challenge[..32];
    if challenge[32] != b'\n' || !nonce.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(io::ErrorKind::InvalidData.into());
    }

    let nonce = str::from_utf8(nonce).unwrap();
    let Some((machine, instance)) = local_identity() else {
        writeln!(io::stdout(), "CBX1 {nonce} {BUILD} - -")?;
        return Err(io::ErrorKind::InvalidData.into());
    };
    writeln!(io::stdout(), "CBX1 {nonce} {BUILD} {machine} {instance}")?;
    io::stdout().flush()?;

    let mut start = [0];
    input.read_exact(&mut start)?;
    if start != *b"+" {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut command = env::args_os().skip(1);
    let launcher = command.next().ok_or(io::ErrorKind::InvalidInput)?;
    Err(Command::new(launcher)
        .args(command)
        .stderr(io::stdout().as_fd().try_clone_to_owned()?)
        .exec())
}

fn main() -> ExitCode {
    let _ = dispatch();
    ExitCode::FAILURE
}
