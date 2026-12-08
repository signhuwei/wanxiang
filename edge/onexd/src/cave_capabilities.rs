use std::collections::HashMap;
use std::sync::{LazyLock, OnceLock};

use onex_core::ipc::{CaveActionStatus, CaveCapabilities};
use onex_core::ws::{AgentRelease, ToolRelease};
use serde::Deserialize;

#[derive(Deserialize)]
pub(crate) struct Qualification {
    agent: String,
    version: String,
    os: String,
    arch: String,
    sha256: String,
    pub(crate) progress: bool,
    #[serde(default)]
    pub(crate) draft_inspect: bool,
    /// L1 work verbs (create/submit/start in the session's own workspace).
    #[serde(default)]
    pub(crate) work_actions: bool,
    /// Lightweight session interconnect (list/read/message).
    #[serde(default)]
    pub(crate) session_interconnect: bool,
    pub(crate) delegation: bool,
}

pub(crate) fn qualification(host: &AgentRelease) -> Option<&'static Qualification> {
    static HOSTS: LazyLock<Vec<Qualification>> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../../../server/src/lntn/host-qualifications.json")).expect("native Dongtian host qualifications")
    });
    HOSTS.iter().find(|row| row.agent == host.agent && row.version == host.version && row.os == host.os
        && row.arch == host.arch && row.sha256.eq_ignore_ascii_case(&host.sha256))
}

#[derive(Deserialize)]
struct LegacySkill {
    name: String,
    kind: String,
    sha256: String,
    releases: HashMap<String, Vec<String>>,
}

fn is_legacy_skill(tool: &ToolRelease, agent: &str) -> bool {
    static LEGACY: OnceLock<LegacySkill> = OnceLock::new();
    let skill = LEGACY.get_or_init(|| {
        serde_json::from_str(include_str!("../../../server/src/dongtian/legacy-skill.json"))
            .expect("issued Dongtian skill identities")
    });
    tool.name == skill.name
        && tool.kind == skill.kind
        && tool.sha256 == skill.sha256
        && tool.delivery.is_some()
        && skill.releases.get(&tool.version).is_some_and(|agents| agents.iter().any(|id| id == agent))
}

/// Operations exposed by OneX for a managed host in this device's applied policy.
/// A configured component is installed during the next normal (non-delegated) launch.
pub(crate) fn for_host(host: &AgentRelease, tools: &[ToolRelease]) -> Option<CaveCapabilities> {
    use CaveActionStatus::{Configured, Supported, Unavailable};
    let selected = crate::tools::select(tools, &host.agent, &host.os, &host.arch);
    let progress = selected.iter().any(|tool| crate::cave_progress::is_release(tool));
    if !progress && !selected.iter().any(|tool| is_legacy_skill(tool, &host.agent)) {
        return None;
    }
    // The native turn identity and final answer were verified together for this release.
    // Older Codex executables may lack the metadata needed to charge and accept a task.
    let host_actions = qualification(host);
    Some(CaveCapabilities {
        read_rules: Configured,
        call_tools: if progress && host_actions.is_some_and(|host| host.progress) { Configured } else { Unavailable },
        inspect_draft: if host_actions.is_some_and(|host| host.draft_inspect)
            && selected.iter().any(|tool| crate::cave_progress::is_draft_release(tool)) { Configured } else { Unavailable },
        start_task: if host_actions.is_some_and(|host| host.delegation) { Supported } else { Unavailable },
        resume_session: Unavailable,
        append_session: Unavailable,
    })
}
