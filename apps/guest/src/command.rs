use crate::script;
use serde::{Deserialize, Deserializer};
use std::{
    collections::BTreeMap,
    env,
    ffi::{CStr, CString, OsStr},
    fs::File,
    io::{self, Read},
    os::{
        fd::AsFd,
        unix::{
            ffi::OsStrExt,
            process::{CommandExt, ExitStatusExt},
        },
    },
    path::PathBuf,
    process::{Command, ExitCode},
};

pub const MARK: &str = "CLANKERBOX_EXEC";
pub const MAX_OPTIONS: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Options {
    argv: Vec<String>,
    #[serde(default, deserialize_with = "present")]
    script_bytes: Option<u64>,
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
    pub fn session(bytes: &[u8]) -> Option<Self> {
        Self::decode(bytes).filter(|cmd| cmd.script_bytes.is_none())
    }

    fn decode(bytes: &[u8]) -> Option<Self> {
        if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
            return None;
        }
        let cmd: Self = serde_json::from_slice(bytes).ok()?;
        (cmd.argv.is_empty() == cmd.script_bytes.is_some()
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

    fn command(self, script: Option<&str>) -> Result<Command, &'static str> {
        let mut command = match script {
            Some(text) => script::interpreter(text).ok_or("invalid")?,
            None => {
                let (program, args) = self.argv.split_first().ok_or("invalid")?;
                let mut command = Command::new(program);
                command.args(args);
                command
            }
        };
        command.env_clear();
        let home = account(self.user, Some(&mut command))
            .and_then(Account::enter)
            .ok_or("user")?;
        let cwd = self.cwd.map(PathBuf::from).or_else(|| script.map(|_| home));
        if let Some(dir) = cwd {
            env::set_current_dir(dir).map_err(|_| "cwd")?;
        }
        for key in ["PATH", "CLANKERBOX_ROOT", MARK] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
        command.envs(self.env);
        Ok(command)
    }
}

fn read() -> Option<Vec<u8>> {
    let mut input = File::from(io::stdin().as_fd().try_clone_to_owned().ok()?);
    let mut length = [0; 4];
    input.read_exact(&mut length).ok()?;
    let size = u32::from_be_bytes(length) as usize;
    if !(1..=MAX_OPTIONS).contains(&size) {
        return None;
    }
    let mut bytes = vec![0; size];
    input.read_exact(&mut bytes).ok()?;
    Some(bytes)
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
    pub fn enter(self) -> Option<PathBuf> {
        unsafe {
            (libc::geteuid() != 0
                || (libc::initgroups(self.name.as_ptr(), self.group as _) == 0
                    && libc::setgid(self.group) == 0
                    && libc::setuid(self.uid) == 0))
                .then_some(self.home)
        }
    }
}

pub fn end() -> Command {
    let mut command = Command::new("/bin/sh");
    command.args(["-c", include_str!("end.sh"), "clankerbox-end"]);
    command
}

pub fn launch() -> &'static str {
    let Some(options) = read().as_deref().and_then(Options::session) else {
        return "invalid";
    };
    let mut command = match options.command(None) {
        Ok(command) => command,
        Err(reason) => return reason,
    };
    match command.exec().kind() {
        io::ErrorKind::NotFound => "not-found",
        io::ErrorKind::PermissionDenied => "permission",
        _ => "spawn",
    }
}

pub fn run(mark: &str, output: File) -> Option<ExitCode> {
    let options = Options::decode(&read()?)?;
    let root = env::var("CLANKERBOX_ROOT").unwrap_or_default();
    if PathBuf::from(format!("{root}/var/run/clankerbox-ended/{mark}")).exists() {
        return Some(ExitCode::from(143));
    }
    let source = options.script_bytes.map(script::read).transpose().ok()?;
    let mut command = options.command(source.as_deref()).ok()?;
    command.env(MARK, mark).stderr(output);
    let status = match source {
        Some(text) => script::run(command, text),
        None => command.status(),
    }
    .ok()?;
    let code = status
        .code()
        .or_else(|| status.signal().map(|signal| 128 + signal))?;
    Some(ExitCode::from(code as u8))
}
