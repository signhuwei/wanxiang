//! Local declarations of cave membership. Server authorization is checked separately.
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};

const MARKER: &str = ".lntn";
const BINDING: &str = "binding.json";
const MAX_BINDING_BYTES: u64 = 4096;

#[derive(Debug, Deserialize, Serialize)]
struct Binding {
    version: u32,
    cave_id: String,
}

#[derive(Debug, Eq, PartialEq)]
pub struct Marker {
    /// Canonical directory containing the marker, used locally for scope and display.
    pub root: PathBuf,
    /// An installation marker can exist before the user selects a default cave.
    pub cave_id: Option<String>,
}

pub fn valid_cave_id(id: &str) -> bool {
    id.strip_prefix("cav_")
        .is_some_and(|s| s.len() == 26 && s.bytes().all(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&b)))
}

pub fn is_initialized() -> bool {
    std::env::home_dir().is_some_and(|home| real_marker(&home).unwrap_or(false))
}

pub fn initialize() -> Result<PathBuf> {
    let home = std::env::home_dir().context("无法确定当前用户的主目录")?;
    ensure_marker(&home)?;
    Ok(home.join(MARKER))
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    metadata.is_symlink()
}

fn real_marker(root: &Path) -> Result<bool> {
    match fs::symlink_metadata(root.join(MARKER)) {
        Ok(info) => {
            ensure!(info.is_dir() && !is_link(&info), ".lntn 必须是普通目录");
            Ok(true)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn ensure_marker(root: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    if let Err(error) = builder.create(root.join(MARKER)) {
        if error.kind() != ErrorKind::AlreadyExists {
            return Err(error.into());
        }
        ensure!(real_marker(root)?, "目录在初始化期间发生变化，请重试");
    }
    Ok(())
}

fn read_binding(marker: &Path) -> Result<Option<String>> {
    let path = marker.join(BINDING);
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let metadata = file.metadata()?;
    ensure!(metadata.is_file() && !is_link(&metadata), "binding.json 必须是普通文件");
    let mut bytes = Vec::new();
    file.take(MAX_BINDING_BYTES + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= MAX_BINDING_BYTES, "binding.json 太大");
    // The file is project input. Do not relay untrusted JSON text into diagnostics.
    let binding: Binding = serde_json::from_slice(&bytes).ok().context("binding.json 格式错误")?;
    ensure!(binding.version == 1 && valid_cave_id(&binding.cave_id), "无效的绑定版本或洞天 ID");
    Ok(Some(binding.cave_id))
}

pub fn discover(path: &Path) -> Result<Option<Marker>> {
    let path = fs::canonicalize(path)?;
    ensure!(path.is_dir(), "请选择工作目录");
    let home = std::env::home_dir().and_then(|p| fs::canonicalize(p).ok());
    discover_from(&path, home.as_deref())
}

fn discover_from(path: &Path, home: Option<&Path>) -> Result<Option<Marker>> {
    for root in path.ancestors() {
        if real_marker(root)? {
            return Ok(Some(Marker { root: root.into(), cave_id: read_binding(&root.join(MARKER))? }));
        }
        if Some(root) == home {
            break;
        }
    }
    Ok(None)
}

/// Save only the local declaration. Never overwrite an existing binding or create membership.
pub fn bind(path: &Path, cave_id: &str) -> Result<()> {
    ensure!(valid_cave_id(cave_id), "洞天 ID 格式无效");
    let root = fs::canonicalize(path)?;
    ensure!(root.is_dir(), "请选择工作目录");
    ensure_marker(&root)?;
    let marker = root.join(MARKER);
    let mut staged = tempfile::NamedTempFile::new_in(&marker)?;
    let binding = Binding { version: 1, cave_id: cave_id.to_owned() };
    serde_json::to_writer(staged.as_file_mut(), &binding)?;
    writeln!(staged)?;
    staged.as_file().sync_all()?;
    match staged.persist_noclobber(marker.join(BINDING)) {
        Ok(_) => Ok(()),
        Err(error) if error.error.kind() == ErrorKind::AlreadyExists => {
            if read_binding(&marker)?.as_deref() == Some(cave_id) {
                return Ok(());
            }
            bail!("目录已有其他洞天绑定");
        }
        Err(error) => Err(error.error.into()),
    }
}

/// Atomically publish the marker relative to the checked directory, even if an
/// ancestor is renamed while the server authorizes a self dispatch.
#[cfg(unix)]
pub(crate) fn bind_open_directory(root: &fs::File, cave: &str) -> Result<()> {
    use rustix::fs::{AtFlags, Mode, OFlags, linkat, mkdirat, openat, unlinkat};
    ensure!(valid_cave_id(cave), "洞天 ID 格式无效");
    match mkdirat(root, MARKER, Mode::from_raw_mode(0o700)) {
        Ok(()) | Err(rustix::io::Errno::EXIST) => {}
        Err(error) => return Err(error.into()),
    }
    let marker = openat(root, MARKER, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty())?;
    let name = format!(".bind-{:032x}", rand::random::<u128>());
    let mut stage = fs::File::from(openat(&marker, name.as_str(),
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC, Mode::from_raw_mode(0o600))?);
    let mut commit = || -> Result<()> {
        serde_json::to_writer(&mut stage, &Binding { version:1, cave_id:cave.into() })?;
        writeln!(stage)?;
        stage.sync_all()?;
        // A concurrent winner is checked by Directory::bind against the requested cave.
        match linkat(&marker, name.as_str(), &marker, BINDING, AtFlags::empty()) {
            Ok(()) | Err(rustix::io::Errno::EXIST) => Ok(()),
            Err(error) => Err(error.into()),
        }
    };
    let result = (commit)();
    let _ = unlinkat(&marker, name.as_str(), AtFlags::empty());
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIRST: &str = "cav_01K4JYZHBRM2AQN64SF7D0V0HB";
    const SECOND: &str = "cav_01K4JYZHBRM2AQN64SF7D0V0HC";

    #[test]
    fn nearest_marker_shadows_ancestors_and_home_sets_the_search_boundary() {
        let outside = tempfile::tempdir().unwrap();
        let outer = outside.path().canonicalize().unwrap();
        let home = outer.join("home");
        let project = home.join("project");
        let nested = project.join("src");
        fs::create_dir_all(&nested).unwrap();
        let current = || discover_from(&nested, Some(&home));

        bind(&outer, FIRST).unwrap();
        assert!(current().unwrap().is_none());
        ensure_marker(&home).unwrap();
        assert_eq!(current().unwrap().unwrap(), Marker { root: home.clone(), cave_id: None });
        bind(&home, FIRST).unwrap();
        assert_eq!(current().unwrap().unwrap().cave_id.as_deref(), Some(FIRST));
        bind(&project, SECOND).unwrap();
        assert_eq!(current().unwrap().unwrap(), Marker { root: project.clone(), cave_id: Some(SECOND.into()) });

        bind(&project, SECOND).unwrap();
        assert!(bind(&project, FIRST).is_err());
        assert!(bind(&nested, "../bad").is_err());
        assert!(!nested.join(MARKER).exists());
        fs::write(project.join(MARKER).join(BINDING), b"{}").unwrap();
        assert!(current().is_err());
    }

    #[test]
    fn concurrent_bind_commits_one_cave_and_retries_converge() {
        let dir = tempfile::tempdir().unwrap();
        let barrier = std::sync::Barrier::new(4);
        let attempts = std::thread::scope(|scope| {
            let jobs = [FIRST, SECOND, FIRST, SECOND].map(|id| {
                let (root, start) = (dir.path(), &barrier);
                scope.spawn(move || {
                    start.wait();
                    (id, bind(root, id).is_ok())
                })
            });
            jobs.map(|job| job.join().unwrap())
        });
        let committed = discover(dir.path()).unwrap().unwrap().cave_id.unwrap();
        assert!(committed == FIRST || committed == SECOND);
        for (id, success) in attempts {
            assert_eq!(success, id == committed);
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_linked_markers_binding_files_and_special_files() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let project = base.join("project");
        fs::create_dir(&project).unwrap();
        bind(base, FIRST).unwrap();
        symlink(base.join(MARKER), project.join(MARKER)).unwrap();
        assert!(discover(&project).is_err());
        assert!(bind(&project, SECOND).is_err());
        fs::remove_file(project.join(MARKER)).unwrap();
        ensure_marker(&project).unwrap();
        let binding = project.join(MARKER).join(BINDING);
        symlink(base.join(MARKER).join(BINDING), &binding).unwrap();
        assert!(discover(&project).is_err());
        assert!(bind(&project, FIRST).is_err());
        fs::remove_file(&binding).unwrap();
        fs::create_dir(&binding).unwrap();
        assert!(discover(&project).is_err());
    }
}
