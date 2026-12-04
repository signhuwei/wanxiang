use std::collections::HashMap;
use std::sync::OnceLock;

use onex_core::ipc::{CaveActionStatus, CaveCapabilities};
use onex_core::ws::{AgentRelease, ToolRelease};
use serde::Deserialize;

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
    if !matches!(host.agent.as_str(), "claude-code" | "codex" | "kimi-code") {
        return None;
    }
    let selected = crate::tools::select(tools, &host.agent, &host.os, &host.arch);
    let progress = selected.iter().any(|tool| crate::cave_progress::is_release(tool));
    if !progress && !selected.iter().any(|tool| is_legacy_skill(tool, &host.agent)) {
        return None;
    }
    // The native turn identity and final answer were verified together for this release.
    // Older Codex executables may lack the metadata needed to charge and accept a task.
    let qualified_delegation = matches!(
        (host.agent.as_str(), host.version.as_str(), host.os.as_str(), host.arch.as_str()),
        ("codex", "0.164.0", "darwin", "arm64")
    );
    Some(CaveCapabilities {
        read_rules: Configured,
        call_tools: if progress { Configured } else { Unavailable },
        start_task: if qualified_delegation { Supported } else { Unavailable },
        resume_session: Unavailable,
        append_session: Unavailable,
    })
}
