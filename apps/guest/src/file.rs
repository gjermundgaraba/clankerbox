use crate::{
    CHUNK,
    account::Account,
    random_id,
    worker::{Failure, INVALID, IO, NOT_FILE, NOT_FOUND, PERMISSION, USER, frame},
};
use serde::Deserialize;
use std::{
    fs::{self, File},
    io::{self, ErrorKind, Read, Write},
    os::{
        fd::{AsFd, IntoRawFd},
        unix::fs::OpenOptionsExt,
    },
    path::Path,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Options {
    path: String,
    #[serde(default, deserialize_with = "crate::account::username")]
    user: Option<String>,
}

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

pub fn transfer(uploading: bool) -> Result<(), Failure> {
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
    Account::resolve(options.user)
        .and_then(|account| account.enter())
        .ok_or(USER)?;
    if uploading {
        upload(path, &mut input, &mut buffer)
    } else {
        if input.read(&mut buffer)? != 0 {
            return Err(INVALID);
        }
        download(path)
    }
}
