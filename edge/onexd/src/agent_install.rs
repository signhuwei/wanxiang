//! Publish a verified Agent into its device-scoped installation. User profiles,
//! workspaces and journals are siblings of this directory and are never moved.
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use onex_core::ws::AgentRelease;

const RECEIPT: &str = ".onex-release.sha256";
pub(crate) const PREVIOUS: &str = ".installed-previous";

pub(crate) fn lock(root: &Path) -> Result<fs::File> {
    crate::launch::private_dir(root)?;
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(root.join(".installation.lock"))?;
    file.try_lock().context("another Agent installation is in progress")?;
    Ok(file)
}

pub(crate) fn matches(installed: &Path, release: &AgentRelease) -> bool {
    let receipt = installed.join(RECEIPT);
    installed.symlink_metadata().is_ok_and(|m| m.is_dir())
        && receipt.symlink_metadata().is_ok_and(|m| m.is_file() && m.len() == 64)
        && fs::read_to_string(receipt).is_ok_and(|sha| sha == release.sha256)
}

pub(crate) fn pending(root: &Path, release: &AgentRelease) -> bool {
    let installed = root.join("installed");
    if installed.is_dir() {
        return !matches(&installed, release);
    }
    if root.join(PREVIOUS).is_dir() {
        return true;
    }
    // Legacy caches have no version file. Do not count partial downloads.
    let Ok(entries) = fs::read_dir(root.join("releases")) else { return false };
    let filename = match (release.os.as_str(), crate::desktop_bundle::Bundle::manages(&release.agent)) {
        ("win32", _) => format!("{}.exe", release.agent),
        (_, true) => format!("{}.dmg", release.agent),
        _ => release.agent.clone(),
    };
    entries.flatten().any(|entry| {
        let name = entry.file_name();
        let Some(digest) = name.to_str().filter(|n| *n != release.sha256 && is_digest(n)) else { return false };
        entry.file_type().is_ok_and(|t| t.is_dir())
            && (entry.path().join(&filename).symlink_metadata().is_ok_and(|m| m.is_file())
                || crate::desktop_bundle::Bundle::legacy(release, digest)
                    .is_some_and(|b| b.has_expanded_entry(&entry.path())))
    })
}

fn is_digest(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

// Only remove authenticated legacy payloads at the exact old cache layout.
// Unknown files, symlinks, and profiles stay untouched.
fn clean_legacy(root: &Path, release: &AgentRelease) -> Result<()> {
    let releases = root.join("releases");
    if !releases.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return Ok(());
    }
    for entry in fs::read_dir(&releases)? {
        let entry = entry?;
        let digest = entry.file_name();
        let Some(digest) = digest.to_str().filter(|s| is_digest(s)) else { continue };
        if !entry.file_type()?.is_dir() || digest == release.sha256 {
            continue;
        }
        let dir = entry.path();
        clean_payload(&dir, release, digest)?;
        let _ = fs::remove_dir(dir); // preserve unknown entries
    }
    Ok(())
}

fn clean_payload(dir: &Path, release: &AgentRelease, digest: &str) -> Result<()> {
    if crate::desktop_bundle::Bundle::manages(&release.agent) {
        return crate::desktop_bundle::clean_legacy(dir, release, digest);
    }
    let name = if release.os == "win32" { format!("{}.exe", release.agent) } else { release.agent.clone() };
    let path = dir.join(name);
    if let Ok(meta) = path.symlink_metadata()
        && meta.is_file()
        && meta.len() <= crate::managed_runtime::artifact_size_limit(&release.agent)
        && crate::managed_runtime::verify(&path, meta.len(), digest).is_ok()
    {
        fs::remove_file(path)?;
    }
    Ok(())
}

fn retire_previous(root: &Path, release: &AgentRelease) -> Result<()> {
    let dir = root.join(PREVIOUS);
    if !dir.try_exists()? {
        return Ok(());
    }
    ensure!(dir.symlink_metadata()?.is_dir(), "invalid previous installation");
    let receipt = dir.join(RECEIPT);
    if receipt.symlink_metadata().is_ok_and(|m| m.is_file() && m.len() == 64) {
        let sha = fs::read_to_string(&receipt)?;
        if is_digest(&sha) {
            clean_payload(&dir, release, &sha)?;
            fs::remove_file(receipt)?;
        }
    }
    if fs::read_dir(&dir)?.next().is_none() {
        fs::remove_dir(dir)?;
    } else {
        // An administrator may have added their own material to an older cache.
        // Keep anything that could not be identified as an exact vendor payload.
        fs::rename(dir, root.join(crate::id::new("retained-files")))?;
    }
    Ok(())
}

// Both paths are on the same filesystem. Keep a recoverable previous directory
// until the candidate has taken its final name, including after a daemon crash.
pub(crate) fn recover(root: &Path) -> Result<()> {
    if !root.join("installed").try_exists()? && root.join(PREVIOUS).try_exists()? {
        fs::rename(root.join(PREVIOUS), root.join("installed")).context("restore previous Agent installation")?;
    }
    Ok(())
}

pub(crate) async fn activate(
    root: &Path,
    release: &AgentRelease,
    image: PathBuf,
    server: Option<&str>,
    lock: fs::File,
    allowed: impl FnOnce() -> bool + Send + 'static,
) -> Result<PathBuf> {
    let slot = root.join("installed");
    let stage = image.parent().context("missing Agent package directory")?.to_owned();
    ensure!(
        stage == slot || stage == root.join("releases").join(&release.sha256),
        "unexpected Agent package directory"
    );
    let entry = if crate::desktop_bundle::Bundle::manages(&release.agent) {
        crate::desktop_bundle::executable(release, image, server).await?
    } else {
        image
    };
    if stage == slot {
        ensure!(allowed(), "approved release changed during preparation");
        return Ok(entry);
    }
    let relative = entry.strip_prefix(&stage)?.to_owned();
    let root = root.to_owned();
    let release = release.clone();
    tokio::task::spawn_blocking(move || {
        let _lock = lock;
        let previous = root.join(PREVIOUS);
        recover(&root)?;
        crate::launch::write_private(&stage.join(RECEIPT), release.sha256.as_bytes())?;
        // A previous interrupted cleanup is safe to finish once the slot exists.
        retire_previous(&root, &release)?;
        let replacing = slot.try_exists()?;
        ensure!(allowed(), "approved release changed during preparation");
        if replacing {
            fs::rename(&slot, &previous).context("move old Agent installation aside")?;
        }
        if let Err(error) = fs::rename(&stage, &slot) {
            recover(&root)?;
            return Err(error).context("publish new Agent installation");
        }
        if replacing {
            if let Err(error) = retire_previous(&root, &release) {
                tracing::warn!(%error, "previous Agent package cleanup deferred");
            }
        }
        if let Err(error) = clean_legacy(&root, &release) {
            tracing::warn!(%error, "could not clean previous verified legacy package");
        }
        Ok(slot.join(relative))
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_switch_recovers_the_only_complete_installation_and_lock_is_exclusive() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let claim = lock(root).unwrap();
        assert!(lock(root).is_err());
        let slot = root.join("installed");
        let previous = root.join(PREVIOUS);
        fs::create_dir(&previous).unwrap();
        fs::write(previous.join("agent"), b"old").unwrap();
        recover(root).unwrap();
        assert_eq!(fs::read(slot.join("agent")).unwrap(), b"old");
        assert!(!previous.exists());
        fs::create_dir(&previous).unwrap();
        fs::write(previous.join("agent"), b"older").unwrap();
        recover(root).unwrap();
        assert_eq!(fs::read(slot.join("agent")).unwrap(), b"old");
        drop(claim);
        lock(root).unwrap();
    }
}
