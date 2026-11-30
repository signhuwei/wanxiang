//! Persist Desktop display data and recently used unit identifiers without login credentials.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
pub(crate) struct StoredProfile {
    pub device_id: String,
    pub tenant_id: String,
    pub tenant_name: String,
    pub user_name: String,
}

fn profile_path(socket: &Path) -> PathBuf {
    socket.with_file_name("desktop-profile.json")
}

pub(crate) fn load(socket: &Path) -> Option<StoredProfile> {
    serde_json::from_reader(File::open(profile_path(socket)).ok()?.take(16 * 1024)).ok()
}

pub(crate) fn store(socket: &Path, profile: &StoredProfile) -> io::Result<()> {
    let path = profile_path(socket);
    let tmp = socket.with_file_name(format!(".desktop-profile.{}.tmp", std::process::id()));
    store_json(path, tmp, profile)
}

fn store_json(path: PathBuf, tmp: PathBuf, value: &impl Serialize) -> io::Result<()> {
    let mut open = OpenOptions::new();
    open.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let mut file = open.open(&tmp)?;
    let result = (|| {
        serde_json::to_writer(&mut file, value)?;
        file.flush()?;
        file.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub(crate) fn clear(socket: &Path) -> io::Result<()> {
    fs::remove_file(profile_path(socket))
}

const UNIT_HISTORY_LIMIT: usize = 8;
const UNIT_HISTORY_FILE: &str = "desktop-unit-history.json";

#[derive(Deserialize, Serialize)]
struct RememberedUnit {
    server_origin: String,
    identifier: String,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(transparent)]
pub(crate) struct RecentUnits(Vec<RememberedUnit>);

impl RecentUnits {
    pub(crate) fn load(socket: &Path) -> Self {
        let Some(file) = File::open(socket.with_file_name(UNIT_HISTORY_FILE)).ok() else { return Self::default() };
        let mut history: Self = serde_json::from_reader(file.take(16 * 1024)).unwrap_or_default();
        history.0.retain(|row| valid_unit_identifier(&row.identifier));
        history.0.truncate(UNIT_HISTORY_LIMIT);
        history
    }

    pub(crate) fn for_server(&self, server_origin: &str) -> Vec<String> {
        self.0.iter().filter(|row| row.server_origin == server_origin).map(|row| row.identifier.clone()).collect()
    }

    pub(crate) fn remember(&mut self, socket: &Path, server_origin: &str, identifier: &str) -> io::Result<()> {
        let identifier = identifier.trim();
        if !valid_unit_identifier(identifier) {
            return Ok(());
        }
        let key = identifier.to_lowercase();
        self.0.retain(|row| row.server_origin != server_origin || row.identifier.to_lowercase() != key);
        self.0.insert(0, RememberedUnit { server_origin: server_origin.into(), identifier: identifier.into() });
        self.0.truncate(UNIT_HISTORY_LIMIT);
        let tmp = socket.with_file_name(format!(".desktop-unit-history.{}.tmp", std::process::id()));
        store_json(socket.with_file_name(UNIT_HISTORY_FILE), tmp, self)
    }
}

fn valid_unit_identifier(identifier: &str) -> bool {
    !identifier.trim().is_empty() && identifier.len() <= 1024 && !identifier.chars().any(char::is_control)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recent_units_round_trip_in_order_and_stay_scoped_and_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("onexd.sock");
        let mut history = RecentUnits::load(&socket);
        let a = "https://one.example.test";
        let b = "https://two.example.test";
        for i in 0..9 {
            history.remember(&socket, a, &format!("Unit {i}")).unwrap();
        }
        history.remember(&socket, b, "Unit 8").unwrap();
        history.remember(&socket, a, "  uNiT 8  ").unwrap();
        history.remember(&socket, a, " ").unwrap();
        let loaded = RecentUnits::load(&socket);
        assert_eq!(loaded.for_server(a), ["uNiT 8", "Unit 7", "Unit 6", "Unit 5", "Unit 4", "Unit 3", "Unit 2"]);
        assert_eq!(loaded.for_server(b), ["Unit 8"]);
    }
}
