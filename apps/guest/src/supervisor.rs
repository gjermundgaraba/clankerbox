use crate::command::{self, MARK, Options};
use serde_json::{Value, json};
use std::{
    env,
    fs::File,
    io::{self, Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::{net::UnixStream as Socket, process::ExitStatusExt},
    },
    process::{ExitCode, ExitStatus, Stdio},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
    process::{Child, Command},
    time::timeout,
};

const PRIVATE: i32 = 3;
const END: &str = include_str!("end.sh");

pub fn inherited() -> io::Result<OwnedFd> {
    if unsafe { libc::fcntl(PRIVATE, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(PRIVATE) })
}

fn spawn(cmd: &mut Command, private: impl AsRawFd) -> io::Result<Child> {
    let fd = private.as_raw_fd();
    unsafe {
        cmd.pre_exec(move || {
            if libc::dup2(fd, PRIVATE) < 0 || libc::fcntl(PRIVATE, libc::F_SETFD, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    cmd.spawn()
}

pub fn start() -> io::Result<(Child, UnixStream)> {
    let (owner, supervisor) = Socket::pair()?;
    owner.set_nonblocking(true)?;
    let control = UnixStream::from_std(owner)?;
    let child = spawn(
        Command::new(env::current_exe()?)
            .arg("--supervise")
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
        supervisor,
    )?;
    Ok((child, control))
}

pub fn launch(fd: OwnedFd) -> io::Result<()> {
    let reason = Options::read().map_or("invalid", command::launch);
    File::from(fd).write_all(reason.as_bytes())
}

async fn end(direct: u32, mark: &str) -> io::Result<bool> {
    let mut helper = Command::new("/bin/sh")
        .args(["-c", END, "clankerbox-end"])
        .stdin(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    helper
        .stdin
        .take()
        .unwrap()
        .write_all(format!("{mark} 10 {direct} {}\n", std::process::id()).as_bytes())
        .await?;
    match timeout(Duration::from_secs(12), helper.wait()).await {
        Ok(status) => Ok(status?.success()),
        Err(_) => {
            timeout(Duration::from_secs(1), helper.kill()).await??;
            Ok(false)
        }
    }
}

fn exited(status: ExitStatus, mut failure: io::PipeReader) -> io::Result<Value> {
    let mut reason = String::new();
    failure.read_to_string(&mut reason)?;
    Ok(if !reason.is_empty() {
        json!({"_tag":"NotStarted", "reason": reason})
    } else if let Some(code) = status.code() {
        json!({"_tag":"Exited", "code": code})
    } else {
        json!({"_tag":"Signaled", "signal": status.signal()})
    })
}

async fn released(
    control: &mut UnixStream,
    child: &mut Child,
    failure: io::PipeReader,
) -> io::Result<bool> {
    let status = tokio::select! {
        _ = control.read_u8() => return Ok(false),
        status = child.wait() => exited(status?, failure)?,
    };
    control.write_all(status.to_string().as_bytes()).await?;
    control.shutdown().await?;
    Ok(control.read_u8().await? == b'+')
}

#[tokio::main(flavor = "current_thread")]
pub async fn supervise(fd: OwnedFd) -> io::Result<ExitCode> {
    let socket = Socket::from(fd);
    socket.set_nonblocking(true)?;
    let mut control = UnixStream::from_std(socket)?;
    let mut random = [0; 16];
    File::open("/dev/urandom")?.read_exact(&mut random)?;
    let mark = format!("{:032x}", u128::from_ne_bytes(random));
    let null = File::options().read(true).write(true).open("/dev/null")?;
    let (failure, writer) = io::pipe()?;
    let mut child = spawn(
        Command::new(env::current_exe()?)
            .arg("--launch")
            .process_group(0)
            .env(MARK, &mark),
        writer,
    )?;
    for fd in 0..=2 {
        unsafe {
            libc::dup2(null.as_raw_fd(), fd);
        }
    }
    if released(&mut control, &mut child, failure)
        .await
        .unwrap_or(false)
    {
        return Ok(ExitCode::SUCCESS);
    }
    let confirmed = end(child.id().unwrap_or(0), &mark).await.unwrap_or(false);
    if child.id().is_some() {
        let _ = child.start_kill();
        timeout(Duration::from_secs(1), child.wait()).await??;
    }
    Ok(if confirmed {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}
