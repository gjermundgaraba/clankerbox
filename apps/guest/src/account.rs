use serde::{Deserialize, Deserializer};
use std::{
    ffi::{CStr, CString, OsStr},
    os::unix::ffi::OsStrExt,
    path::PathBuf,
    process::Command,
};

pub fn username<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let name = String::deserialize(d)?;
    if name.is_empty() || name.contains('\0') {
        return Err(serde::de::Error::custom("invalid user"));
    }
    Ok(Some(name))
}

pub struct Account {
    pub uid: libc::uid_t,
    pub home: PathBuf,
    group: libc::gid_t,
    name: CString,
    shell: std::ffi::OsString,
}

impl Account {
    pub fn resolve(user: Option<String>) -> Option<Self> {
        let name = user.map(|name| CString::new(name).unwrap());
        Self::lookup(name, unsafe { libc::geteuid() })
    }

    pub fn by_uid(uid: libc::uid_t) -> Option<Self> {
        Self::lookup(None, uid)
    }

    fn lookup(name: Option<CString>, requested: libc::uid_t) -> Option<Self> {
        unsafe {
            let uid = libc::geteuid();
            let account = match name {
                Some(name) => libc::getpwnam(name.as_ptr()),
                None => libc::getpwuid(requested),
            }
            .as_ref()?;
            let username = CStr::from_ptr(account.pw_name).to_owned();
            let home = PathBuf::from(OsStr::from_bytes(CStr::from_ptr(account.pw_dir).to_bytes()));
            (uid == 0 || uid == account.pw_uid).then_some(Account {
                uid: account.pw_uid,
                home,
                group: account.pw_gid,
                name: username,
                shell: OsStr::from_bytes(CStr::from_ptr(account.pw_shell).to_bytes()).to_owned(),
            })
        }
    }

    pub fn configure(&self, command: &mut Command) {
        let login = OsStr::from_bytes(self.name.to_bytes());
        command
            .env("HOME", &self.home)
            .env("SHELL", &self.shell)
            .env("LOGNAME", login)
            .env("USER", login);
    }

    pub fn enter(&self) -> Option<()> {
        unsafe {
            (libc::geteuid() != 0
                || (libc::initgroups(self.name.as_ptr(), self.group as _) == 0
                    && libc::setgid(self.group) == 0
                    && libc::setuid(self.uid) == 0))
                .then_some(())
        }
    }
}
