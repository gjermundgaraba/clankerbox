use crate::{
    command,
    worker::{Failure, INVALID, UNAVAILABLE, USER},
};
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
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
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
    let mut run: proto::RunParams = serde_json::from_value(params.take()).map_err(|_| INVALID)?;
    if !run.interactive {
        return Err(INVALID);
    }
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

pub fn connect(user: Option<String>, launch: Option<&mut Value>) -> Result<UnixStream, Failure> {
    let root = env::var_os("CLANKERBOX_ROOT").unwrap_or_default();
    let base = Path::new("/").join(root).join("var/lib/clankerbox");
    let mut server = Command::new(base.join("clankermux"));
    server
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    let account = command::account(user, Some(&mut server)).ok_or(USER)?;
    if let Some(params) = launch {
        program(params, &account.home)?;
    }
    let dir = base.join(format!("terminals-{}", account.uid));
    prepare(&dir, account.uid).map_err(|_| UNAVAILABLE)?;
    account.enter().ok_or(USER)?;
    let socket = dir.join("s");
    match UnixStream::connect(&socket) {
        Ok(stream) => return Ok(stream),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => (),
        Err(_) => return Err(UNAVAILABLE),
    }
    server
        .current_dir(&dir)
        .env("XDG_STATE_HOME", &dir)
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
