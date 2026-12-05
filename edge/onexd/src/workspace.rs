//! Wire identity for a verified launch or native session directory.
use std::path::Path;
use onex_core::directory::{canonical_directory as directory_path, root_hash as directory_hash};

use serde::Serialize;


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
