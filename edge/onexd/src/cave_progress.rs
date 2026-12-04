use std::sync::LazyLock;

use onex_core::{ipc::Request, ws::ToolRelease};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::hosted_search::{McpConfig, ipc_call, tool_error};

#[derive(Deserialize)]
struct Release { name: String, version: String, kind: String, sha256: String, agents: Vec<String>, delivery: String }
static RELEASE: LazyLock<Release> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/dongtian/progress-release.json")).expect("built-in progress release"));
static DESCRIPTOR: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/dongtian/plugin/skills/onex-dongtian/cave-progress.json")).expect("built-in progress descriptor"));

pub(crate) fn is_release(tool: &ToolRelease) -> bool {
    tool.name == RELEASE.name && tool.version == RELEASE.version && tool.kind == RELEASE.kind
        && tool.sha256 == RELEASE.sha256 && tool.delivery.as_deref() == Some(RELEASE.delivery.as_str())
        && tool.agents.iter().all(|agent| RELEASE.agents.contains(agent))
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.strip_prefix("cav_").is_some_and(|s| s.len() == 26 && s.bytes().all(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&b)))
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
