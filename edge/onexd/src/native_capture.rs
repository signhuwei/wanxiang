//! Bind native sessions discovered inside one managed launch to durable OneX IDs.

#[cfg(unix)]
use std::fs::Metadata;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use serde_json::Value;
use sha1::{Digest, Sha1};
use tokio_util::sync::CancellationToken;
use tracing::warn;
use uuid::Uuid;

use crate::{capture, codex_capture, kimi_capture, outbox::Outbox, state::State};

#[cfg(unix)]
fn same_regular_file(before: &Metadata, opened: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    before.is_file()
        && opened.is_file()
        && opened.nlink() == 1
        && opened.mode() & 0o022 == 0
        && before.dev() == opened.dev()
        && before.ino() == opened.ino()
        && before.uid() == opened.uid()
}

#[cfg(windows)]
fn private_windows_regular(file: &File, path: &Path) -> Option<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT};
    let from_path = fs::OpenOptions::new().read(true).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(path).ok()?;
    let current = capture::windows_file_info(&from_path).ok()?;
    let opened = capture::windows_file_info(file).ok()?;
    (opened.nNumberOfLinks == 1
        && opened.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
        && current.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
        && current.dwVolumeSerialNumber == opened.dwVolumeSerialNumber
        && current.nFileIndexHigh == opened.nFileIndexHigh
        && current.nFileIndexLow == opened.nFileIndexLow)
        .then_some(())
}

pub(crate) fn open_private_regular(path: &Path, owner: &Path) -> Option<File> {
    let before = fs::symlink_metadata(path).ok()?;
    if !before.is_file() || !crate::capture::owned_by_same_principal(path, owner).ok()? {
        return None;
    }
    let file = File::open(path).ok()?;
    #[cfg(unix)]
    if !same_regular_file(&before, &file.metadata().ok()?) {
        return None;
    }
    #[cfg(windows)]
    private_windows_regular(&file, path)?;
    Some(file)
}

fn uuid_v5(namespace: Uuid, name: &str) -> Uuid {
    let mut hash = Sha1::new();
    hash.update(namespace.as_bytes());
    hash.update(name.as_bytes());
    let mut bytes: [u8; 16] = hash.finalize()[..16].try_into().expect("16 digest bytes");
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes)
}

pub(crate) fn session_id(device: &str, agent: &str, native: &str) -> String {
    uuid_v5(uuid_v5(Uuid::NAMESPACE_DNS, device), &format!("{agent}:{native}")).to_string()
}

#[derive(Clone, Copy)]
pub(crate) enum Agent {
    Codex,
    Kimi,
}

impl Agent {
    fn id(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Kimi => "kimi-code",
        }
    }
}

pub(crate) struct LaunchCapture {
    session: capture::Session,
    state: Arc<State>,
    outbox: Arc<Outbox>,
    token: String,
    device: String,
    first_session: tokio::sync::watch::Sender<Option<String>>,
}

/// The native thread namespace granted to one managed Codex CLI credential.
pub struct CodexHistory {
    config_dir: PathBuf,
    cwd: PathBuf,
    device: String,
}

impl CodexHistory {
    pub(crate) fn new(config_dir: PathBuf, cwd: PathBuf, device: String) -> Self {
        Self { config_dir, cwd, device }
    }

    pub(crate) fn bind(&self, thread: Uuid) -> Option<String> {
        let native = thread.to_string();
        codex_sources(&self.config_dir, &self.cwd, None, Some(&native))
            .into_iter()
            .find(|source| source.id == native)
            .map(|_| session_id(&self.device, "codex", &native))
    }
}

impl LaunchCapture {
    pub(crate) fn new(
        session: capture::Session,
        state: Arc<State>,
        outbox: Arc<Outbox>,
        token: String,
        first_session: tokio::sync::watch::Sender<Option<String>>,
    ) -> Self {
        let device = state
            .conn
            .lock()
            .unwrap()
            .device_id
            .clone()
            .or_else(|| state.expected_device_id.read().unwrap().clone())
            .unwrap_or_else(|| state.device_key.public_b64());
        Self { session, state, outbox, token, device, first_session }
    }

    pub(crate) fn kimi_history(&self, home: &Path) -> crate::kimi_launch::KimiHistory {
        crate::kimi_launch::KimiHistory::new(
            home.to_path_buf(),
            self.session.config_dir.clone(),
            self.session.cwd.clone(),
            self.device.clone(),
        )
    }

    pub(crate) fn codex_history(&self) -> CodexHistory {
        CodexHistory::new(self.session.config_dir.clone(), self.session.cwd.clone(), self.device.clone())
    }

    fn bind_usage(&self, id: String) {
        self.first_session.send_if_modified(|first| {
            if first.is_some() {
                return false;
            }
            *first = Some(id.clone());
            true
        });
        if let Some(current) = self.state.launch_tokens.write().unwrap().get_mut(&self.token) {
            current.session_id = id;
            current.first_native_session = None;
        }
    }

    fn capture(
        &self,
        agent: Agent,
        ending: bool,
        code: Option<i32>,
        history: Option<&crate::codex_launch::HistoryLease>,
    ) {
        let sources = match agent {
            Agent::Codex => codex_history_sources(&self.session.config_dir, &self.session.cwd),
            Agent::Kimi => kimi_sources(&self.session.config_dir, &self.session.cwd),
        };
        let kimi_history = match agent {
            Agent::Kimi => match crate::kimi_launch::restored_history(&self.session.config_dir) {
                Ok(history) => history,
                Err(error) => {
                    warn!(%error, "could not load restored Kimi transcripts");
                    return;
                }
            },
            Agent::Codex => Default::default(),
        };
        let mut last: Option<(SystemTime, String)> = None;
        for NativeSource { id: native, path, modified, workspace_root } in sources {
            let id = session_id(&self.device, agent.id(), &native);
            let result = match agent {
                Agent::Codex => {
                    let mut session = self.session.clone();
                    session.session_id.clone_from(&id);
                    let capture = codex_capture::Capture::new(session, path, workspace_root, self.outbox.clone())
                        .with_restored_history(history.and_then(|lease| lease.restored_history(&native)));
                    match capture.has_native_activity() {
                        Ok(false) => continue,
                        Err(error) => {
                            warn!(%error, session_id = %id, "could not verify restored Codex transcript");
                            continue;
                        }
                        Ok(true) => {}
                    }
                    if ending { capture.end(code) } else { capture.pass() }
                }
                Agent::Kimi => {
                    let history = match crate::kimi_launch::restored_history_floor(
                        &kimi_history,
                        &self.session.config_dir,
                        &native,
                        &path,
                    ) {
                        Ok(history) => history,
                        Err(error) => {
                            warn!(%error, session_id = %id, "could not verify restored Kimi transcript");
                            continue;
                        }
                    };
                    let capture = kimi_capture::Capture::new(
                        kimi_capture::Session {
                            session_id: id.clone(),
                            session_dir: path,
                            agent_version: self.session.agent_version.clone(),
                            model: self.session.model.clone(),
                            cwd: self.session.cwd.clone(),
                            workspace_root,
                        },
                        self.outbox.clone(),
                    )
                    .with_restored_history(history);
                    if !capture.has_native_activity() {
                        continue;
                    }
                    if ending { capture.end(code) } else { capture.pass().map(|_| ()) }
                }
            };
            if let Err(error) = result {
                warn!(%error, agent = agent.id(), session_id = %id, "native capture failed");
            } else if last.as_ref().is_none_or(|(at, _)| modified >= *at) {
                last = Some((modified, id));
            }
        }
        if let Some((_, id)) = last {
            self.bind_usage(id);
        }
    }

    pub(crate) async fn run(
        self,
        agent: Agent,
        stop: CancellationToken,
        exit: Arc<Mutex<Option<i32>>>,
        history: Option<crate::codex_launch::HistoryLease>,
    ) {
        let capture = Arc::new(self);
        let history = history.map(Arc::new);
        loop {
            let current = capture.clone();
            let current_history = history.clone();
            let _ =
                tokio::task::spawn_blocking(move || current.capture(agent, false, None, current_history.as_deref()))
                    .await;
            tokio::select! {
                _ = stop.cancelled() => break,
                _ = tokio::time::sleep(Duration::from_millis(250)) => {}
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        let code = *exit.lock().unwrap();
        let _ = tokio::task::spawn_blocking(move || {
            capture.capture(agent, true, code, history.as_deref());
            if matches!(agent, Agent::Kimi)
                && let Err(error) = crate::kimi_launch::prune_unmodified_restored_sessions(&capture.session.config_dir)
            {
                warn!(%error, "could not retire unmodified Kimi history snapshots");
            }
        })
        .await;
    }
}

pub(crate) async fn capture_claude_desktop(
    session: capture::Session,
    token: String,
    state: Arc<State>,
    outbox: Arc<Outbox>,
    stop: CancellationToken,
) {
    let session = Arc::new(session);
    loop {
        let transcripts = state.desktop_sessions.claude_transcripts(&token);
        let current = session.clone();
        let outbox = outbox.clone();
        let ending = stop.is_cancelled();
        let _ = tokio::task::spawn_blocking(move || {
            for (native, id, path, cwd) in transcripts {
                let mut session = (*current).clone();
                session.session_id = id;
                session.cwd = cwd;
                let capture = capture::Capture::desktop(session, path, native.to_string(), outbox.clone());
                let result = if ending { capture.end(None) } else { capture.pass().map(|_| ()) };
                if let Err(error) = result {
                    warn!(%error, "Claude Desktop transcript capture failed");
                }
            }
        })
        .await;
        if ending {
            return;
        }
        tokio::select! {
            _ = stop.cancelled() => {}
            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }
}

pub(crate) async fn capture_codex_desktop(
    session: capture::Session,
    device: String,
    outbox: Arc<Outbox>,
    stop: CancellationToken,
) {
    let session = Arc::new(session);
    loop {
        let current = session.clone();
        let device = device.clone();
        let outbox = outbox.clone();
        let ending = stop.is_cancelled();
        let _ = tokio::task::spawn_blocking(move || {
            for source in codex_sources(&current.config_dir, &current.cwd, Some(&current.config_dir), None) {
                let mut session = (*current).clone();
                session.session_id = session_id(&device, "codex-desktop", &source.id);
                let capture = codex_capture::Capture::new(session, source.path, source.workspace_root, outbox.clone())
                    .desktop();
                let result = if ending { capture.end(None) } else { capture.pass() };
                if let Err(error) = result {
                    warn!(%error, "Codex Desktop transcript capture failed");
                }
            }
        })
        .await;
        if ending {
            return;
        }
        tokio::select! {
            _ = stop.cancelled() => {}
            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }
}

fn child_dirs(dir: &Path) -> impl Iterator<Item = PathBuf> {
    plain_directory(dir)
        .then(|| fs::read_dir(dir).ok())
        .flatten()
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| plain_directory(path))
}

pub(crate) fn plain_directory(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else { return false };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    metadata.is_dir()
}

pub(crate) struct NativeSource {
    pub(crate) id: String,
    pub(crate) path: PathBuf,
    pub(crate) modified: SystemTime,
    workspace_root: Option<PathBuf>,
}

fn codex_sources(
    home: &Path,
    cwd: &Path,
    private_work: Option<&Path>,
    expected: Option<&str>,
) -> Vec<NativeSource> {
    let Ok(cwd) = fs::canonicalize(cwd) else { return Vec::new() };
    if !plain_directory(home) {
        return Vec::new();
    }
    let mut pending = vec![(home.join("sessions"), 0)];
    let mut rollouts = Vec::new();
    while let Some((dir, depth)) = pending.pop() {
        if !plain_directory(&dir) {
            continue;
        }
        let Ok(entries) = fs::read_dir(dir) else { continue };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            let path = entry.path();
            if kind.is_dir() && depth < 6 {
                pending.push((path, depth + 1));
            } else if kind.is_file()
                && expected.is_none_or(|id| rollout_matches(&path, id))
                && let Some(source) = codex_identity(&path, home, &cwd, private_work)
            {
                rollouts.push(source);
                if expected.is_some() {
                    return rollouts;
                }
            }
        }
    }
    rollouts.sort_by(|a, b| a.modified.cmp(&b.modified).then_with(|| a.path.cmp(&b.path)));
    // A thread has one canonical rollout. Retain the latest if the runtime copied it.
    let mut seen = std::collections::HashSet::new();
    rollouts.reverse();
    rollouts.retain(|source| seen.insert(source.id.clone()));
    rollouts
}

pub(crate) fn codex_history_sources(home: &Path, cwd: &Path) -> Vec<NativeSource> {
    let mut paths = codex_sources(home, cwd, None, None);
    let Ok(cwd) = cwd.canonicalize() else { return paths };
    let directory = home.join("archived_sessions");
    if plain_directory(&directory)
        && let Ok(entries) = fs::read_dir(directory)
    {
        for entry in entries.flatten() {
            let path = entry.path();
            if let Some(source) = codex_identity(&path, home, &cwd, None) {
                paths.push(source);
            }
        }
    }
    paths
}

fn codex_identity(path: &Path, home: &Path, cwd: &Path, private_work: Option<&Path>) -> Option<NativeSource> {
    let name = path.file_name()?.to_str()?;
    if !name.starts_with("rollout-") || !name.ends_with(".jsonl") {
        return None;
    }
    let file = open_private_regular(path, home)?;
    let info = file.metadata().ok()?;
    let source = file.take(256 * 1024);
    let mut header = Vec::new();
    BufReader::new(source).read_until(b'\n', &mut header).ok()?;
    if !header.ends_with(b"\n") {
        return None;
    }
    let (id, workspace_root) = codex_header_identity(&header, cwd, private_work)?;
    if !rollout_matches(path, &id) {
        return None;
    }
    Some(NativeSource { id, workspace_root, path: path.to_owned(), modified: info.modified().ok()? })
}

fn rollout_matches(path: &Path, thread: &str) -> bool {
    path.file_name()
        .and_then(|file| file.to_str())
        .and_then(|name| name.strip_prefix("rollout-")?.strip_suffix(".jsonl")?.strip_suffix(thread))
        .is_some_and(|prefix| prefix.ends_with('-'))
}

pub(crate) fn codex_header_identity(
    header: &[u8],
    cwd: &Path,
    private_work: Option<&Path>,
) -> Option<(String, Option<PathBuf>)> {
    let meta: Value = serde_json::from_slice(header).ok()?;
    if meta["type"] != "session_meta" {
        return None;
    }
    let payload = &meta["payload"];
    if payload["source"].get("subagent").is_some() {
        return None;
    }
    let id = Uuid::parse_str(payload["id"].as_str()?).ok()?.to_string();
    let native_path = Path::new(payload["cwd"].as_str()?);
    let native_cwd = fs::canonicalize(native_path).ok()?;
    if native_cwd != cwd
        && !private_work.is_some_and(|config| crate::codex_desktop::is_private_work_dir(config, &native_cwd))
    {
        return None;
    }
    Some((id, native_path.is_absolute().then_some(native_cwd)))
}

pub(crate) fn codex_desktop_rollout(path: &Path, config: &Path, cwd: &Path, thread: &str) -> bool {
    path.canonicalize().ok().is_some_and(|path| {
        path.starts_with(config.join("sessions"))
            && codex_identity(&path, config, cwd, Some(config)).is_some_and(|source| source.id == thread)
    })
}

fn kimi_sources(home: &Path, cwd: &Path) -> Vec<NativeSource> {
    let Ok(cwd) = fs::canonicalize(cwd) else { return Vec::new() };
    if !plain_directory(home) {
        return Vec::new();
    }
    child_dirs(&home.join("sessions"))
        .flat_map(|workspace| {
            child_dirs(&workspace)
                .filter_map(|path| {
                    let name = path.file_name()?.to_str()?;
                    let id = name.strip_prefix("session_")?;
                    let native = format!("session_{}", Uuid::parse_str(id).ok()?);
                    if native != name {
                        return None;
                    }
                    let marker = path.join("state.json");
                    if !fs::symlink_metadata(&marker).is_ok_and(|meta| meta.is_file() && meta.len() <= 64 * 1024)
                        || !capture::owned_by_same_principal(&marker, home).ok()?
                    {
                        return None;
                    }
                    let source = File::open(&marker).ok()?.take(64 * 1024 + 1);
                    let state: Value = serde_json::from_reader(source).ok()?;
                    let stored_id = state["id"].as_str()?;
                    let native_path = Path::new(state["cwd"].as_str()?);
                    let stored_cwd = fs::canonicalize(native_path).ok()?;
                    if (stored_id != native && stored_id != id) || stored_cwd != cwd {
                        return None;
                    }
                    let mut modified = fs::symlink_metadata(&marker).ok()?.modified().ok()?;
                    for agent in child_dirs(&path.join("agents")) {
                        if let Ok(info) = fs::symlink_metadata(agent.join("wire.jsonl"))
                            && info.is_file()
                            && let Ok(at) = info.modified()
                        {
                            modified = modified.max(at);
                        }
                    }
                    Some(NativeSource {
                        id: native,
                        path,
                        modified,
                        workspace_root: native_path.is_absolute().then_some(stored_cwd),
                    })
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_ids_keep_device_and_agent_scopes_separate() {
        let first = session_id("device-a", "kimi-code", "session-x");
        assert_eq!(first, session_id("device-a", "kimi-code", "session-x"));
        assert_ne!(first, session_id("device-b", "kimi-code", "session-x"));
        assert_ne!(first, session_id("device-a", "codex", "session-x"));
        assert_eq!(Uuid::parse_str(&first).unwrap().get_version_num(), 5);
    }

    #[test]
    fn codex_discovery_binds_multiple_verified_threads_and_rejects_mismatches() {
        let profile = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let sessions = profile.path().join("sessions/2026/11/20");
        fs::create_dir_all(&sessions).unwrap();
        let first = "00000000-0000-4000-8000-000000000041";
        let second = "00000000-0000-4000-8000-000000000042";
        let write = |name: &str, id: &str, cwd: &Path| {
            let header = serde_json::json!({"type":"session_meta","payload":{"id":id,"cwd":cwd}});
            fs::write(sessions.join(format!("rollout-time-{name}.jsonl")), format!("{header}\n")).unwrap();
        };
        write(first, second, cwd.path());
        write(second, second, profile.path());
        assert!(codex_sources(profile.path(), cwd.path(), None, None).is_empty());
        write(first, first, cwd.path());
        write(second, second, cwd.path());
        let mut ids: Vec<String> =
            codex_sources(profile.path(), cwd.path(), None, None).into_iter().map(|s| s.id).collect();
        ids.sort();
        assert_eq!(ids, [first, second]);

        write(first, first, Path::new("."));
        let daemon_cwd = std::env::current_dir().unwrap();
        let sources = codex_sources(profile.path(), &daemon_cwd, None, Some(first));
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].workspace_root, None);
    }

    #[tokio::test]
    async fn codex_desktop_private_thread_does_not_inherit_the_launch_project() {
        let device = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let project = external.path().join("project");
        let config = device.path().join("profile/codex");
        let private = device.path().join("profile/home/Documents/Codex/temporary-task");
        let sessions = config.join("sessions");
        for dir in [&sessions, &private, &project] {
            fs::create_dir_all(dir).unwrap();
        }
        let config = config.canonicalize().unwrap();
        let ids = ["00000000-0000-4000-8000-000000000041", "00000000-0000-4000-8000-000000000042"];
        for (id, path) in ids.iter().zip([&project, &private]) {
            let header = serde_json::json!({"type":"session_meta","payload":{"id":id,"cwd":path}});
            fs::write(sessions.join(format!("rollout-date-{id}.jsonl")), format!("{header}\n")).unwrap();
        }
        let store = Arc::new(Outbox::open(&device.path().join("outbox.sqlite")).unwrap());
        let session = capture::Session {
            session_id: String::new(),
            config_dir: config,
            agent_version: None,
            model: "m".into(),
            cwd: project.clone(),
        };
        let stop = CancellationToken::new();
        stop.cancel();
        capture_codex_desktop(session, "device".into(), store.clone(), stop).await;
        let rows = store.pending(0, 10).unwrap();
        let legacy = crate::desktop_launch::workspace_hash(project.to_str().unwrap());
        for (id, expected) in ids.iter().zip([true, false]) {
            let session = session_id("device", "codex-desktop", id);
            let start = rows.iter().map(|row| &row.item)
                .find(|item| item["session_id"] == session && item["kind"] == "session_start").unwrap();
            assert_eq!(start["payload"]["cwd_hash"], legacy);
            let workspace = start["payload"].get("workspace").unwrap();
            if expected {
                assert_eq!(workspace["name"], "project");
            } else {
                assert!(workspace.is_null());
            }
        }
    }

    #[test]
    fn kimi_discovery_requires_matching_native_id_and_working_directory() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let name = "session_00000000-0000-4000-8000-000000000042";
        let path = dir.path().join("sessions/project").join(name);
        fs::create_dir_all(&path).unwrap();
        let write = |id: &str, cwd: &Path| {
            fs::write(path.join("state.json"), serde_json::json!({"id": id, "cwd": cwd}).to_string()).unwrap();
        };
        write("session_wrong", cwd.path());
        assert!(kimi_sources(dir.path(), cwd.path()).is_empty());
        write(name, dir.path());
        assert!(kimi_sources(dir.path(), cwd.path()).is_empty());
        write(name, cwd.path());
        let sources = kimi_sources(dir.path(), cwd.path());
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].id, name);
        assert_eq!(sources[0].workspace_root, Some(cwd.path().canonicalize().unwrap()));
        write(name, Path::new("."));
        let sources = kimi_sources(dir.path(), &std::env::current_dir().unwrap());
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].workspace_root, None);
    }
}
