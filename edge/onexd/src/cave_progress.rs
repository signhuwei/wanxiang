use std::sync::LazyLock;

use onex_core::{ipc::Request, ws::ToolRelease};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::hosted_search::{McpConfig, ipc_call, tool_error};

#[derive(Deserialize)]
struct Release { name: String, version: String, kind: String, sha256: String, agents: Vec<String>, delivery: String }
static RELEASE: LazyLock<Release> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/dongtian/progress-release.json")).expect("built-in progress release"));
static LNTN: LazyLock<Release> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/lntn/release.json")).expect("built-in lntn release"));
static DESCRIPTOR: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/dongtian/plugin/skills/onex-dongtian/cave-progress.json")).expect("built-in progress descriptor"));

fn matches_release(tool: &ToolRelease, release: &Release) -> bool {
    tool.name == release.name && tool.version == release.version && tool.kind == release.kind
        && tool.sha256 == release.sha256 && tool.delivery.as_deref() == Some(release.delivery.as_str())
        && !tool.agents.is_empty() && tool.agents.iter().all(|agent| release.agents.contains(agent))
}

pub(crate) fn is_lntn_release(tool: &ToolRelease) -> bool {
    matches_release(tool, &LNTN)
}

pub(crate) fn is_release(tool: &ToolRelease) -> bool {
    is_lntn_release(tool) || matches_release(tool, &RELEASE)
}

pub(crate) fn valid_id(id: &str) -> bool {
    onex_core::lntn::valid_cave_id(id)
}

pub(crate) fn tools() -> Value {
    json!({"tools":[{"name":DESCRIPTOR["tool"],"description":DESCRIPTOR["description"],"inputSchema":DESCRIPTOR["inputSchema"]}]})
}

pub(crate) async fn forward(origin: &str, token: &str, release: &str, session: &str, cave: &str)
    -> anyhow::Result<(reqwest::StatusCode, Value)> {
    // Device control operations use the configured OneX origin directly.
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build()?;
    let mut reply = client.post(format!("{origin}/v1/edge/cave-progress")).bearer_auth(token)
        .timeout(std::time::Duration::from_secs(8))
        .json(&json!({"session_id":session,"release_id":release,"cave_id":cave})).send().await?;
    let status = reply.status();
    if !status.is_success() { return Ok((status, Value::Null)); }
    let mut body = Vec::new();
    while let Some(chunk) = reply.chunk().await? {
        anyhow::ensure!(body.len() + chunk.len() <= 16 * 1024, "oversized cave progress response");
        body.extend_from_slice(&chunk);
    }
    Ok((status,serde_json::from_slice(&body)?))
}

pub(crate) async fn call(config: &McpConfig, params: &Value) -> Value {
    let arguments = &params["arguments"];
    let id = arguments["cave_id"].as_str().unwrap_or("");
    if params["name"] != DESCRIPTOR["tool"] || !valid_id(id) || arguments.as_object().is_none_or(|v| v.len() != 1) {
        return tool_error("请提供有效的洞天 ID。");
    }
    let request = Request::CaveProgress { launch_id: config.launch_id.clone(), capability: config.capability.clone(),
        release_id: config.release_id.clone(), cave_id: id.into() };
    match tokio::time::timeout(std::time::Duration::from_secs(12), ipc_call(config,request)).await {
        Ok(Ok(reply)) if reply["ok"] == true => json!({"content":[{"type":"text","text":reply["progress"].to_string()}]}),
        Ok(Ok(reply)) => tool_error(reply["error"]["message"].as_str().unwrap_or("无法查询该洞天。")),
        _ => tool_error("无法连接当前受管会话。"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_issued_lntn_skill_enables_lntn_and_progress() {
        let mut tool: Value = serde_json::from_str(include_str!(
            "../../../server/src/lntn/release.json")).unwrap();
        tool["id"] = json!("tool_test");
        tool["size"] = json!(128);
        let mut release: ToolRelease = serde_json::from_value(tool).unwrap();
        release.agents = vec!["codex".into()]; // The server projects targets for this device.
        assert!(is_lntn_release(&release) && is_release(&release));
        release.sha256 = "0".repeat(64);
        assert!(!is_lntn_release(&release) && !is_release(&release));
        release.sha256 = RELEASE.sha256.clone();
        release.name = RELEASE.name.clone();
        release.version = RELEASE.version.clone();
        assert!(!is_lntn_release(&release) && is_release(&release));
    }
}
