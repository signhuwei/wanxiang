//! A locally authorized, single-level inventory. Absolute paths never leave this process.
use std::path::{Component, Path};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, ensure};
use onex_core::ipc::{DirectorySnapshot, Request};

pub async fn run(args: &[String]) -> Result<()> {
    let status = super::call(&Request::Status).await?;
    let device_id = status["device_id"].as_str().context("请先登录当前 Edge")?.to_owned();
    let snapshot = match args {
        [cmd] if cmd == "clear" => None,
        [cmd, root] if cmd == "publish" => {
            ensure!(status["lntn_enabled"] == true, "请先启用此设备的灵通并取得签发");
            Some(capture(Path::new(root))?)
        }
        _ => anyhow::bail!("用法：onex lntn directories publish <目录> 或 onex lntn directories clear"),
    };
    super::print_reply(super::call(&Request::LntnDirectorySnapshot { device_id, snapshot }).await?)
}

fn displayable(s: &str) -> bool {
    !s.is_empty()
        && s.encode_utf16().count() <= 255
        && !s.starts_with('.')
        && !s.ends_with(['.', ' '])
        && !s.contains(['<', '>', ':', '"', '/', '\\', '|', '?', '*'])
        && !s.chars().any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}

fn capture(path: &Path) -> Result<DirectorySnapshot> {
    ensure!(!path.as_os_str().is_empty(), "请选择目录");
    let root = std::env::current_dir()?.join(path);
    ensure!(!root.components().any(|c| c == Component::ParentDir), "请选择不含 .. 的目录");
    let root_name = root
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| displayable(s))
        .context("请选择可显示名称的项目目录")?
        .into();
    let mut names = list(&root)?;
    names.sort();
    ensure!(serde_json::to_vec(&names)?.len() <= 48 * 1024, "目录清单太大，请选择较小的根目录");
    let captured_at_ms = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis().try_into()?;
    let root_hashes = names.iter().filter_map(|name| {
        let directory = onex_core::directory::Directory::open(&root.join(name)).ok()?;
        Some((name.clone(), directory.identity().ok()?))
    }).collect();
    Ok(DirectorySnapshot { root_name, names, root_hashes, captured_at_ms })
}

#[cfg(unix)]
fn list(root: &Path) -> Result<Vec<String>> {
    use rustix::fs::{AtFlags, Dir, FileType, Mode, OFlags, open, openat, statat};
    let flags = OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::RDONLY;
    let mut fd = open("/", flags, Mode::empty())?;
    for component in root.components() {
        if let Component::Normal(name) = component {
            fd = openat(&fd, name, flags, Mode::empty()).context("目录不可访问或包含符号链接")?;
        }
    }
    let mut names = Vec::new();
    for (i, entry) in Dir::read_from(&fd)?.enumerate() {
        ensure!(i < 4096, "条目太多，请选择较小的根目录");
        let entry = entry?;
        let filename = entry.file_name();
        let Some(name) = filename.to_str().ok().filter(|s| displayable(s)) else { continue };
        let kind = statat(&fd, filename, AtFlags::SYMLINK_NOFOLLOW)?;
        if FileType::from_raw_mode(kind.st_mode) == FileType::Directory {
            ensure!(names.len() < 256, "子目录太多，请选择较小的根目录");
            names.push(name.to_owned());
        }
    }
    Ok(names)
}

#[cfg(windows)]
fn list(root: &Path) -> Result<Vec<String>> {
    use std::fs::{self, OpenOptions};
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::path::Prefix;
    // Hold read-shared handles to the entire chain while enumerating, so it cannot
    // be exchanged for a junction or renamed between validation and read_dir.
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
    };
    ensure!(
        root.is_absolute()
            && matches!(root.components().next(), Some(Component::Prefix(p)) if
        matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))),
        "请选择本机磁盘目录"
    );
    let ancestors: Vec<_> = root.ancestors().collect();
    let mut guards = Vec::new();
    for ancestor in ancestors.into_iter().rev() {
        let handle = OpenOptions::new()
            .access_mode(0)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(ancestor)?;
        let metadata = handle.metadata()?;
        ensure!(
            metadata.is_dir() && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "目录不可访问或包含重解析点"
        );
        guards.push(handle);
    }
    let mut names = Vec::new();
    for (i, entry) in fs::read_dir(root)?.enumerate() {
        ensure!(i < 4096, "条目太多，请选择较小的根目录");
        let entry = entry?;
        let filename = entry.file_name();
        let Some(name) = filename.to_str().filter(|s| displayable(s)) else { continue };
        let info = entry.metadata()?;
        if info.is_dir() && info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
            ensure!(names.len() < 256, "子目录太多，请选择较小的根目录");
            names.push(name.to_owned());
        }
    }
    Ok(names)
}
