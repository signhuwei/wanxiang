//! Result submission identity, per onexd-api §3.3. Server owns durable delivery.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitIdentity {
    pub submit_key: String,
    pub deliverable_revision: u64,
    pub content_hash: String,
}

impl SubmitIdentity {
    pub fn new(submit_key: String, deliverable_revision: u64, content_hash: String) -> Self {
        Self { submit_key, deliverable_revision, content_hash }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubmitResult {
    Replay { receipt_id: String },
    DuplicateContent,
    AlreadySubmitted,
    NewVersion { receipt_id: String },
}

impl SubmitResult {
    pub fn conflict_reason(&self) -> Option<&'static str> {
        match self {
            Self::DuplicateContent => Some("duplicate_content"),
            Self::AlreadySubmitted => Some("already_submitted"),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
struct SubmitRecord {
    receipt_id: String,
    deliverable_revision: u64,
    content_hash: String,
}

/// In-memory identity ledger for a single caller scope.
#[derive(Debug, Clone, Default)]
pub struct SubmitDeduplicator {
    keys: HashMap<String, (String, String, SubmitRecord)>,
    versions: HashMap<(String, String), std::collections::BTreeMap<u64, SubmitRecord>>,
}

impl SubmitDeduplicator {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn judge(&mut self, command_id: &str, session_id: &str, identity: &SubmitIdentity) -> SubmitResult {
        if let Some((command, session, record)) = self.keys.get(&identity.submit_key) {
            return if command == command_id
                && session == session_id
                && record.deliverable_revision == identity.deliverable_revision
                && record.content_hash == identity.content_hash
            {
                SubmitResult::Replay { receipt_id: record.receipt_id.clone() }
            } else {
                SubmitResult::DuplicateContent
            };
        }

        let versions = self.versions.entry((command_id.into(), session_id.into())).or_default();
        let revision = identity.deliverable_revision;
        if let Some(record) = versions.get(&revision) {
            if record.content_hash != identity.content_hash {
                return SubmitResult::AlreadySubmitted;
            }
            // CONTRACT-PENDING: §3.3 does not explicitly cover a fresh key for identical content
            // at the same revision. Preserve the one delivery and bind the retry key to it.
            self.keys.insert(identity.submit_key.clone(), (command_id.into(), session_id.into(), record.clone()));
            return SubmitResult::Replay { receipt_id: record.receipt_id.clone() };
        }
        if versions.last_key_value().is_some_and(|(latest, _)| revision < *latest) {
            return SubmitResult::AlreadySubmitted;
        }

        let receipt_id = format!("rct_{:032x}", rand::random::<u128>());
        let record = SubmitRecord {
            receipt_id: receipt_id.clone(),
            deliverable_revision: revision,
            content_hash: identity.content_hash.clone(),
        };
        versions.insert(revision, record.clone());
        self.keys.insert(identity.submit_key.clone(), (command_id.into(), session_id.into(), record));
        SubmitResult::NewVersion { receipt_id }
    }
}
