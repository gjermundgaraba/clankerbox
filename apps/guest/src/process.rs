use serde::{Deserialize, Serialize};
#[cfg(target_os = "macos")]
use std::ptr::{null, null_mut};
use std::{
    io,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
};

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Identity {
    pub boot: String,
    pub pid: u32,
    pub birth: String,
}

pub struct Watch {
    fd: OwnedFd,
    identity: Identity,
}

impl Watch {
    pub fn open(pid: u32) -> io::Result<Option<Self>> {
        if pid == 0 || pid > libc::pid_t::MAX as u32 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let (fd, birth) = match Self::arm(pid) {
            Ok(Some(pair)) => pair,
            Ok(None) => return Ok(None),
            Err(error) if error.raw_os_error() == Some(libc::ESRCH) => return Ok(None),
            Err(error) => return Err(error),
        };
        let boot = Self::boot()?;
        if boot.len() != 36 || !boot.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(Some(Self {
            fd,
            identity: Identity { boot, pid, birth },
        }))
    }

    pub fn identity(&self) -> &Identity {
        &self.identity
    }
}

#[cfg(target_os = "linux")]
impl Watch {
    fn boot() -> io::Result<String> {
        Ok(std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?
            .trim_end()
            .into())
    }

    fn arm(pid: u32) -> io::Result<Option<(OwnedFd, String)>> {
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::c_long, 0_i64) };
        if fd == -1 {
            let error = io::Error::last_os_error();
            // pidfd_open returns ENOENT when only a non-leader thread has this ID.
            if error.raw_os_error() == Some(libc::ENOENT) {
                return Ok(None);
            }
            return Err(error);
        }
        let fd = unsafe { OwnedFd::from_raw_fd(fd as _) };
        let stat = std::fs::read(format!("/proc/{pid}/stat"));
        if Self::exited(&fd, 0)? {
            return Ok(None);
        }

        // Field 2 (comm) can contain spaces, ')' and non-UTF-8 bytes.
        let stat = stat?;
        let end = stat
            .iter()
            .rposition(|&b| b == b')')
            .ok_or(io::ErrorKind::InvalidData)?;
        let ticks = str::from_utf8(&stat[end + 1..])
            .ok()
            .and_then(|fields| fields.split_ascii_whitespace().nth(22 - 3))
            .and_then(|ticks| ticks.parse::<u64>().ok())
            .ok_or(io::ErrorKind::InvalidData)?;
        Ok(Some((fd, ticks.to_string())))
    }

    fn exited(fd: &OwnedFd, timeout: i32) -> io::Result<bool> {
        let mut events = [
            libc::pollfd {
                fd: fd.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: libc::STDOUT_FILENO,
                events: 0,
                revents: 0,
            },
        ];
        match unsafe { libc::poll(events.as_mut_ptr(), 2, timeout) } {
            -1 => Err(io::Error::last_os_error()),
            0 => Ok(false),
            _ if events[0].revents & libc::POLLIN != 0 => Ok(true),
            _ => Err(io::ErrorKind::BrokenPipe.into()),
        }
    }

    pub fn wait(self) -> io::Result<()> {
        if Self::exited(&self.fd, -1)? {
            Ok(())
        } else {
            Err(io::ErrorKind::TimedOut.into())
        }
    }
}

#[cfg(target_os = "macos")]
impl Watch {
    fn boot() -> io::Result<String> {
        let mut bytes = [0u8; 37];
        let mut size = bytes.len();
        let name = c"kern.bootsessionuuid".as_ptr();
        let data = bytes.as_mut_ptr().cast();
        if unsafe { libc::sysctlbyname(name, data, &mut size, null_mut(), 0) } == -1 {
            return Err(io::Error::last_os_error());
        }
        if size != bytes.len() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(str::from_utf8(&bytes[..36])
            .map_err(|_| io::ErrorKind::InvalidData)?
            .into())
    }

    fn birth(pid: u32) -> io::Result<String> {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = size_of::<libc::proc_bsdinfo>() as i32;
        let read = unsafe {
            libc::proc_pidinfo(
                pid as _,
                libc::PROC_PIDTBSDINFO,
                0,
                (&raw mut info).cast(),
                size,
            )
        };
        if read == 0 {
            return Err(io::Error::last_os_error());
        }
        if read != size || info.pbi_pid != pid {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(format!(
            "{}.{:06}",
            info.pbi_start_tvsec, info.pbi_start_tvusec
        ))
    }

    fn arm(pid: u32) -> io::Result<Option<(OwnedFd, String)>> {
        let birth = Self::birth(pid)?;
        let fd = unsafe { libc::kqueue() };
        if fd == -1 {
            return Err(io::Error::last_os_error());
        }
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        let changes = [
            libc::kevent {
                ident: pid as _,
                filter: libc::EVFILT_PROC,
                flags: libc::EV_ADD,
                fflags: libc::NOTE_EXIT,
                data: 0,
                udata: null_mut(),
            },
            libc::kevent {
                ident: libc::STDOUT_FILENO as _,
                filter: libc::EVFILT_WRITE,
                flags: libc::EV_ADD | libc::EV_CLEAR,
                fflags: 0,
                data: 0,
                udata: null_mut(),
            },
        ];
        if unsafe { libc::kevent(fd.as_raw_fd(), changes.as_ptr(), 2, null_mut(), 0, null()) } == -1
        {
            return Err(io::Error::last_os_error());
        }
        // NOTE_EXIT only captures exits after registration.
        Ok((Self::birth(pid)? == birth).then_some((fd, birth)))
    }

    pub fn wait(self) -> io::Result<()> {
        let mut event: libc::kevent = unsafe { std::mem::zeroed() };
        loop {
            if unsafe { libc::kevent(self.fd.as_raw_fd(), null(), 0, &mut event, 1, null()) } == -1
            {
                return Err(io::Error::last_os_error());
            }
            if event.flags & libc::EV_ERROR != 0 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if event.filter == libc::EVFILT_PROC && event.fflags & libc::NOTE_EXIT != 0 {
                return Ok(());
            }
            if event.flags & libc::EV_EOF != 0 {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
        }
    }
}
