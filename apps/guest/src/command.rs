use serde::{Deserialize, Deserializer};
use std::{
    collections::BTreeMap,
    env,
    ffi::{CStr, CString, OsStr},
    fs::File,
    io::{self, Read},
    os::{
        fd::AsFd,
        unix::{ffi::OsStrExt, process::CommandExt},
    },
    path::PathBuf,
    process::Command,
};

pub const MARK: &str = "CLANKERBOX_EXEC";
pub const MAX_OPTIONS: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Options {
    argv: Vec<String>,
    #[serde(default, deserialize_with = "username")]
    user: Option<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    #[serde(default, deserialize_with = "present")]
    cwd: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub timeout_seconds: Option<u64>,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

pub fn username<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let name = String::deserialize(d)?;
    if name.is_empty() || name.contains('\0') {
        return Err(serde::de::Error::custom("invalid user"));
    }
    Ok(Some(name))
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name != MARK
        && name
            .bytes()
            .enumerate()
            .all(|(i, b)| b == b'_' || b.is_ascii_alphabetic() || (i > 0 && b.is_ascii_digit()))
}

impl Options {
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
            return None;
        }
        let cmd: Self = serde_json::from_slice(bytes).ok()?;
        (!cmd.argv.is_empty()
            && cmd.argv.iter().all(|s| !s.contains('\0'))
            && cmd.cwd.as_ref().is_none_or(|s| !s.contains('\0'))
            && cmd
                .env
                .iter()
                .all(|(name, value)| valid_name(name) && !value.contains('\0'))
            && cmd
                .timeout_seconds
                .is_none_or(|s| (1..=9_007_199_254_740_991).contains(&s)))
        .then_some(cmd)
    }

    pub fn read() -> Option<Self> {
        let mut input = File::from(io::stdin().as_fd().try_clone_to_owned().ok()?);
        let mut length = [0; 4];
        input.read_exact(&mut length).ok()?;
        let size = u32::from_be_bytes(length) as usize;
        if !(1..=MAX_OPTIONS).contains(&size) {
            return None;
        }
        let mut bytes = vec![0; size];
        input.read_exact(&mut bytes).ok()?;
        Self::decode(&bytes)
    }
}

pub struct Account {
    pub uid: libc::uid_t,
    pub home: PathBuf,
    group: libc::gid_t,
    name: CString,
}

pub fn account(user: Option<String>, command: Option<&mut Command>) -> Option<Account> {
    let name = user.map(|name| CString::new(name).unwrap());
    unsafe {
        let uid = libc::geteuid();
        let account = match name {
            Some(name) => libc::getpwnam(name.as_ptr()),
            None => libc::getpwuid(uid),
        }
        .as_ref()?;
        let username = CStr::from_ptr(account.pw_name).to_owned();
        let home = PathBuf::from(OsStr::from_bytes(CStr::from_ptr(account.pw_dir).to_bytes()));
        if let Some(command) = command {
            let login = OsStr::from_bytes(username.to_bytes());
            command
                .env("HOME", &home)
                .env(
                    "SHELL",
                    OsStr::from_bytes(CStr::from_ptr(account.pw_shell).to_bytes()),
                )
                .env("LOGNAME", login)
                .env("USER", login);
        }
        (uid == 0 || uid == account.pw_uid).then_some(Account {
            uid: account.pw_uid,
            home,
            group: account.pw_gid,
            name: username,
        })
    }
}

impl Account {
    pub fn enter(self) -> Option<()> {
        unsafe {
            (libc::geteuid() != 0
                || (libc::initgroups(self.name.as_ptr(), self.group as _) == 0
                    && libc::setgid(self.group) == 0
                    && libc::setuid(self.uid) == 0))
                .then_some(())
        }
    }
}

pub fn end() -> Command {
    let mut command = Command::new("/bin/sh");
    command.args(["-c", include_str!("end.sh"), "clankerbox-end"]);
    command
}

pub fn launch(options: Options, host: Option<(&str, File)>) -> &'static str {
    let mut command = Command::new(&options.argv[0]);
    command.env_clear().args(&options.argv[1..]);
    if account(options.user, Some(&mut command))
        .and_then(Account::enter)
        .is_none()
    {
        return "user";
    }
    if options
        .cwd
        .is_some_and(|dir| env::set_current_dir(dir).is_err())
    {
        return "cwd";
    }
    for key in ["PATH", "CLANKERBOX_ROOT", MARK] {
        if let Some(value) = env::var_os(key) {
            command.env(key, value);
        }
    }
    if let Some((mark, output)) = host {
        command.env(MARK, mark).stderr(output);
    }
    match command.envs(options.env).exec().kind() {
        io::ErrorKind::NotFound => "not-found",
        io::ErrorKind::PermissionDenied => "permission",
        _ => "spawn",
    }
}
