//! Wire identity for a verified launch or native session directory.
use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::outbox::Outbox;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Workspace {
    root_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    work_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    work_root_hash: Option<String>,
}

impl Workspace {
    pub(crate) fn root_hash(&self) -> &str {
        &self.root_hash
    }

    pub(crate) fn for_capture(path: &Path, outbox: &Outbox) -> Option<Self> {
        Self::resolve(path, outbox.path().parent()?)
    }

    pub(crate) fn resolve(path: &Path, device_dir: &Path) -> Option<Self> {
        if !path.is_absolute() {
            return None;
        }
        let path = directory_path(path)?;
        let device = directory_path(device_dir)?;
        // Both the default desktop workspace and private agent homes are managed data.
        let storage = device.parent().filter(|dir| dir.ends_with("devices")).unwrap_or(&device);
        if path.starts_with(storage) || workbuddy_runtime(&path) {
            return None;
        }
        let name = path.file_name().and_then(|name| name.to_str()).filter(|s| {
            !s.trim().is_empty()
                && s.encode_utf16().count() <= 255
                && !s.contains(['/', '\\'])
                && !s.chars().any(|c| c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        }).map(str::to_owned);
        let root_hash = directory_hash(&path)?;
        let binding = onex_core::lntn::discover(&path).ok().flatten().and_then(|marker| {
            let id = marker.cave_id?;
            let bound_root = directory_path(&marker.root)?;
            Some((id, directory_hash(&bound_root)?))
        });
        let (work_id, work_root_hash) = binding.unzip();
        Some(Self { root_hash, name, work_id, work_root_hash })
    }
}

fn directory_hash(path: &Path) -> Option<String> {
    #[cfg(unix)]
    let digest = {
        use std::os::unix::ffi::OsStrExt;
        Sha256::digest(path.as_os_str().as_bytes())
    };
    #[cfg(windows)]
    let digest = Sha256::digest(crate::desktop_launch::path_text(path).ok()?.as_bytes());
    Some(crate::capture::hex(&digest))
}

// Darwin realpath can preserve the caller's case on case-insensitive volumes.
// F_GETPATH returns the spelling of the opened directory on its own volume.
#[cfg(target_os = "macos")]
fn directory_path(path: &Path) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::fd::AsRawFd;
    use std::os::unix::{ffi::OsStringExt, fs::OpenOptionsExt};

    let dir = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY).open(path).ok()?;
    let mut buf = vec![0u8; libc::PATH_MAX as usize];
    // SAFETY: F_GETPATH takes a live fd and a writable PATH_MAX-byte buffer.
    if unsafe { libc::fcntl(dir.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) } == -1 {
        return None;
    }
    buf.truncate(buf.iter().position(|b| *b == 0)?);
    Some(OsString::from_vec(buf).into())
}

#[cfg(not(target_os = "macos"))]
fn directory_path(path: &Path) -> Option<PathBuf> {
    let path = path.canonicalize().ok()?;
    path.is_dir().then_some(path)
}

// WorkBuddy's sidecar runtime lives outside the device directory.
fn workbuddy_runtime(path: &Path) -> bool {
    #[cfg(windows)]
    let tmp = std::env::temp_dir();
    #[cfg(not(windows))]
    let tmp = Path::new("/private/tmp");
    tmp.canonicalize().ok().and_then(|tmp| path.strip_prefix(tmp).ok())
        .and_then(|relative| relative.components().next())
        .is_some_and(|root| root.as_os_str().to_string_lossy().starts_with("onex-wb-"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn nested_capture_keeps_its_own_identity_and_carries_the_bound_root_digest() {
        let device = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let nested = project.path().join("src");
        std::fs::create_dir(&nested).unwrap();
        let before = Workspace::resolve(&nested, device.path()).unwrap();
        let root = Workspace::resolve(project.path(), device.path()).unwrap();
        let cave = "cav_01K4JYZHBRM2AQN64SF7D0V0HB";
        onex_core::lntn::bind(project.path(), cave).unwrap();
        let nested = json!(Workspace::resolve(&nested, device.path()).unwrap());
        assert_eq!(nested, json!({
            "root_hash": before.root_hash(), "name": "src", "work_id": cave, "work_root_hash": root.root_hash()
        }));
        assert_ne!(before.root_hash(), root.root_hash());
    }

    #[test]
    fn alias_hashes_the_real_root_and_only_the_leaf_is_disclosed() {
        let device = tempfile::tempdir().unwrap();
        let outbox = Outbox::open(&device.path().join("outbox.sqlite")).unwrap();
        let outside = tempfile::tempdir().unwrap();
        let project = outside.path().join("项目");
        let nested = project.join("src");
        std::fs::create_dir_all(&nested).unwrap();
        let alias = nested.join("..");
        let expected = crate::desktop_launch::workspace_hash(
            &crate::desktop_launch::path_text(&project.canonicalize().unwrap()).unwrap()
        );
        assert_eq!(json!(Workspace::for_capture(&alias, &outbox)), json!({"root_hash":expected, "name":"项目"}));
        #[cfg(unix)]
        {
            let link = outside.path().join("link");
            std::os::unix::fs::symlink(&project, &link).unwrap();
            assert_eq!(Workspace::for_capture(&alias, &outbox), Workspace::for_capture(&link, &outbox));
            let unsafe_leaf = outside.path().join("a\\b");
            std::fs::create_dir(&unsafe_leaf).unwrap();
            assert!(json!(Workspace::for_capture(&unsafe_leaf, &outbox)).get("name").is_none());
        }
        let mixed = outside.path().join("Mixed");
        std::fs::create_dir(&mixed).unwrap();
        let lower = outside.path().join("mixed");
        if lower.is_dir() {
            assert_eq!(Workspace::for_capture(&mixed, &outbox), Workspace::for_capture(&lower, &outbox));
        } else {
            std::fs::create_dir(&lower).unwrap();
            assert_ne!(Workspace::for_capture(&mixed, &outbox), Workspace::for_capture(&lower, &outbox));
        }
        let managed = device.path().join("workspaces/default");
        std::fs::create_dir_all(&managed).unwrap();
        for unknown in [&managed, &project.join("deleted"), Path::new("relative")] {
            assert_eq!(Workspace::for_capture(unknown, &outbox), None);
        }
    }
}
