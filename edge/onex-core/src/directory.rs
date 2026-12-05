//! Device-local identity of an explicitly selected directory.
use std::{
    fs::File,
    path::{Component, Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirectoryIdentity {
    pub root_hash: String,
    pub directory_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cave_id: Option<String>,
}

pub fn path_text(path: &Path) -> Result<String> {
    let path = path.to_str().context("desktop path is not UTF-8")?;
    #[cfg(windows)]
    {
        if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
            return Ok(format!(r"\\{unc}"));
        }
        if let Some(drive) = path.strip_prefix(r"\\?\").filter(|s| s.as_bytes().get(1) == Some(&b':')) {
            return Ok(drive.into());
        }
    }
    Ok(path.into())
}

pub fn root_hash(path: &Path) -> Option<String> {
    #[cfg(unix)]
    let digest = {
        use std::os::unix::ffi::OsStrExt;
        Sha256::digest(path.as_os_str().as_bytes())
    };
    #[cfg(windows)]
    let digest = Sha256::digest(path_text(path).ok()?.as_bytes());
    Some(format!("{digest:x}"))
}

#[cfg(target_os = "macos")]
fn opened_path(file: &File) -> Option<PathBuf> {
    use std::{
        ffi::OsString,
        os::{fd::AsRawFd, unix::ffi::OsStringExt},
    };
    let mut buf = vec![0u8; libc::PATH_MAX as usize];
    // SAFETY: F_GETPATH takes a live fd and a writable PATH_MAX-byte buffer.
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) } == -1 {
        return None;
    }
    buf.truncate(buf.iter().position(|b| *b == 0)?);
    Some(OsString::from_vec(buf).into())
}

pub fn canonical_directory(path: &Path) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let file = File::options().read(true).custom_flags(libc::O_DIRECTORY).open(path).ok()?;
        opened_path(&file)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let canonical = path.canonicalize().ok()?;
        canonical.is_dir().then_some(canonical)
    }
}

pub struct Directory {
    path: PathBuf,
    handle: File,
    #[cfg(windows)]
    _ancestors: Vec<File>,
}

impl Directory {
    pub fn open(path: &Path) -> Result<Self> {
        ensure!(path.is_absolute() && !path.components().any(|c| c == Component::ParentDir), "请选择本机绝对目录");
        #[cfg(unix)]
        let handle = {
            use rustix::fs::{Mode, OFlags, open, openat};
            let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::DIRECTORY;
            let mut fd = open("/", flags, Mode::empty())?;
            for part in path.components() {
                if let Component::Normal(name) = part {
                    fd = openat(&fd, name, flags, Mode::empty())?;
                }
            }
            File::from(fd)
        };
        #[cfg(windows)]
        let (handle, _ancestors) = {
            use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            };
            ensure!(
                matches!(path.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_))),
                "请选择本机磁盘目录"
            );
            let mut guards = Vec::new();
            for ancestor in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
                let f = File::options()
                    .access_mode(0)
                    .share_mode(FILE_SHARE_READ)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(ancestor)?;
                let m = f.metadata()?;
                ensure!(m.is_dir() && m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0, "工作目录包含重解析点");
                guards.push(f);
            }
            (guards.pop().context("目录无效")?, guards)
        };
        #[cfg(target_os = "macos")]
        let path = opened_path(&handle).context("无法核验目录位置")?;
        #[cfg(not(target_os = "macos"))]
        let path = path.canonicalize()?;
        let d = Self {
            handle,
            path,
            #[cfg(windows)]
            _ancestors,
        };
        d.check_location()?;
        Ok(d)
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn is_process_cwd(&self) -> Result<bool> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let cwd = File::open(".")?.metadata()?;
            let checked = self.handle.metadata()?;
            Ok((cwd.dev(), cwd.ino()) == (checked.dev(), checked.ino()))
        }
        #[cfg(windows)]
        {
            Ok(canonical_directory(&std::env::current_dir()?).as_deref() == Some(self.path()))
        }
    }
    pub fn check_location(&self) -> Result<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let saved = self.handle.metadata()?;
            let current = self.path.symlink_metadata()?;
            ensure!(
                current.is_dir()
                    && (saved.dev(), saved.ino()) == (current.dev(), current.ino())
                    && canonical_directory(&self.path).as_deref() == Some(self.path()),
                "工作目录已经移动或更换"
            );
        }
        Ok(())
    }
    pub fn identity(&self) -> Result<DirectoryIdentity> {
        self.check_location()?;
        let metadata = self.handle.metadata()?;
        #[cfg(unix)]
        let object = {
            use std::os::unix::fs::MetadataExt;
            // A filesystem without birth times can still publish names for browsing.
            // Inode numbers alone can be recycled after a directory is removed.
            let birth = metadata.created()?.duration_since(std::time::UNIX_EPOCH)?.as_nanos();
            format!("unix/{}/{}/{birth}", metadata.dev(), metadata.ino())
        };
        #[cfg(windows)]
        let object = {
            use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
            use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
            let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
            // SAFETY: the open directory handle and output record remain valid throughout this call.
            ensure!(
                unsafe { GetFileInformationByHandle(self.handle.as_raw_handle(), &mut info) } != 0,
                "无法核验目录身份"
            );
            format!(
                "windows/{}/{}/{}/{}",
                info.dwVolumeSerialNumber,
                info.nFileIndexHigh,
                info.nFileIndexLow,
                metadata.creation_time()
            )
        };
        let marker = crate::lntn::discover(&self.path)?;
        self.check_location()?;
        Ok(DirectoryIdentity {
            root_hash: root_hash(&self.path).context("目录格式无效")?,
            directory_id: format!("{:x}", Sha256::digest(object.as_bytes())),
            cave_id: marker.and_then(|m| m.cave_id),
        })
    }
    pub fn bind(&self, cave_id: &str) -> Result<()> {
        let info = self.identity()?;
        ensure!(info.cave_id.as_deref().is_none_or(|v| v == cave_id), "工作目录属于其他洞天");
        let exact = crate::lntn::discover(self.path())?
            .is_some_and(|mark| mark.root == self.path && mark.cave_id.as_deref() == Some(cave_id));
        if !exact {
            #[cfg(unix)]
            crate::lntn::bind_open_directory(&self.handle, cave_id)?;
            #[cfg(windows)]
            crate::lntn::bind(self.path(), cave_id)?;
        }
        ensure!(self.identity()?.cave_id.as_deref() == Some(cave_id), "目录或洞天已变更");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_replacement_at_the_same_path_cannot_reuse_the_directory_identity() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let selected = root.join("selected");
        fs::create_dir(&selected).unwrap();
        let directory = Directory::open(&selected).unwrap();
        let first = directory.identity().unwrap();
        // Windows holds rename-excluding handles while the directory is selected.
        #[cfg(windows)]
        drop(directory);
        fs::rename(&selected, root.join("former")).unwrap();
        fs::create_dir(&selected).unwrap();
        let replacement = Directory::open(&selected).unwrap().identity().unwrap();
        assert_eq!(first.root_hash, replacement.root_hash);
        assert_ne!(first.directory_id, replacement.directory_id);
        #[cfg(unix)]
        assert!(directory.check_location().is_err());
    }

    #[cfg(unix)]
    #[test]
    fn binds_only_the_selected_directory_and_preserves_another_cave() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let path = root.join("project");
        let child = path.join("child");
        fs::create_dir_all(&child).unwrap();
        symlink(&path, root.join("alias")).unwrap();
        assert!(Directory::open(&root.join("alias/child")).is_err());
        let first = "cav_01K4JYZHBRM2AQN64SF7D0V0HB";
        let second = "cav_01K4JYZHBRM2AQN64SF7D0V0HC";
        crate::lntn::bind(&path, first).unwrap();
        let dir = Directory::open(&child).unwrap();
        assert!(dir.bind(second).is_err());
        assert!(!child.join(".lntn").exists());
        dir.bind(first).unwrap();
        dir.bind(first).unwrap();
        assert!(child.join(".lntn/binding.json").is_file());
        assert_eq!(dir.identity().unwrap().cave_id.as_deref(), Some(first));
        assert!(dir.bind(second).is_err());
    }
}
