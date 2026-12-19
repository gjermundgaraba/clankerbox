use std::{
    io::{self, Read, Write},
    os::fd::AsRawFd,
    process::{Command, ExitStatus, Stdio},
};

pub fn read(bytes: u64) -> io::Result<String> {
    let mut text = String::new();
    if io::stdin().take(bytes).read_to_string(&mut text)? as u64 != bytes {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(text)
}

pub fn interpreter(text: &str) -> Option<Command> {
    let Some(shebang) = text.strip_prefix("#!") else {
        return Some(Command::new("/bin/sh"));
    };
    let blank = [' ', '\t'];
    let line = shebang.split('\n').next()?.trim_matches(blank);
    let (name, args) = line.split_once(blank).unwrap_or((line, ""));
    if name.is_empty() {
        return None;
    }
    let mut command = Command::new(name);
    let args = args.trim_start_matches(blank);
    // Linux passes the tail of #! as one argument, macOS splits it on blanks.
    #[cfg(target_os = "linux")]
    if !args.is_empty() {
        command.arg(args);
    }
    #[cfg(target_os = "macos")]
    command.args(args.split(blank).filter(|arg| !arg.is_empty()));
    Some(command)
}

#[cfg(target_os = "linux")]
pub fn run(mut command: Command, text: String) -> io::Result<ExitStatus> {
    use std::{
        fs::File,
        os::{fd::FromRawFd, unix::fs::PermissionsExt},
    };

    let fd = unsafe { libc::memfd_create(c"script".as_ptr(), 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut script = unsafe { File::from_raw_fd(fd) };
    script.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    script.write_all(text.as_bytes())?;
    drop(text);
    let status = command
        .arg(format!("/proc/self/fd/{}", script.as_raw_fd()))
        .stdin(Stdio::null())
        .status();
    script.set_len(0)?;
    status
}

#[cfg(target_os = "macos")]
pub fn run(mut command: Command, text: String) -> io::Result<ExitStatus> {
    let (reader, mut writer) = io::pipe()?;
    let fd = reader.as_raw_fd();
    if unsafe { libc::fcntl(fd, libc::F_SETFD, 0) } < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut child = command
        .arg(format!("/dev/fd/{fd}"))
        .stdin(Stdio::null())
        .spawn()?;
    drop(reader);
    let sent = writer.write_all(text.as_bytes());
    drop(writer);
    let status = child.wait()?;
    if let Err(error) = sent
        && error.kind() != io::ErrorKind::BrokenPipe
    {
        return Err(error);
    }
    Ok(status)
}
