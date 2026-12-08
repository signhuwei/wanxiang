use std::sync::LazyLock;

use onex_core::{ipc::Request, ws::ToolRelease};
use onex_core::ipc::{SessionAction, WorkItemAction};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::hosted_search::{McpConfig, McpMode, ipc_call, tool_error};

#[derive(Deserialize)]
struct Release { name: String, version: String, kind: String, sha256: String, agents: Vec<String>, delivery: String }
static RELEASE: LazyLock<Release> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/dongtian/progress-release.json")).expect("built-in progress release"));
static LNTN: LazyLock<Release> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/lntn/release.json")).expect("built-in lntn release"));
static LNTN_DRAFT: LazyLock<Release> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/lntn/releases/1.1.0/release.json")).expect("built-in lntn draft release"));
static LNTN_WORKFLOW: LazyLock<Release> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/lntn/releases/1.2.0/release.json")).expect("built-in lntn workflow release"));
static DRAFT_DESCRIPTOR: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/lntn/releases/1.1.0/draft-inspect.json")).expect("built-in lntn draft descriptor"));
static DESCRIPTOR: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/dongtian/plugin/skills/onex-dongtian/cave-progress.json")).expect("built-in progress descriptor"));
static WORK_CREATE: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/lntn/releases/1.2.0/work-create.json")).expect("built-in work create descriptor"));
static WORK_SUBMIT: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/lntn/releases/1.2.0/work-submit.json")).expect("built-in work submit descriptor"));
static WORK_START: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/lntn/releases/1.2.0/work-start.json")).expect("built-in work start descriptor"));
static SESSION_LIST: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/lntn/releases/1.2.0/session-list.json")).expect("built-in session list descriptor"));
static SESSION_READ: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/lntn/releases/1.2.0/session-read.json")).expect("built-in session read descriptor"));
static SESSION_MESSAGE: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!(
    "../../../server/src/lntn/releases/1.2.0/session-message.json")).expect("built-in session message descriptor"));

fn matches_release(tool: &ToolRelease, release: &Release) -> bool {
    tool.name == release.name && tool.version == release.version && tool.kind == release.kind
        && tool.sha256 == release.sha256 && tool.delivery.as_deref() == Some(release.delivery.as_str())
        && !tool.agents.is_empty() && tool.agents.iter().all(|agent| release.agents.contains(agent))
}

pub(crate) fn is_lntn_release(tool: &ToolRelease) -> bool {
    matches_release(tool, &LNTN) || is_draft_release(tool)
}

pub(crate) fn is_workflow_release(tool: &ToolRelease) -> bool {
    matches_release(tool, &LNTN_WORKFLOW)
}

pub(crate) fn is_draft_release(tool: &ToolRelease) -> bool {
    matches_release(tool, &LNTN_DRAFT) || is_workflow_release(tool)
}

pub(crate) fn is_release(tool: &ToolRelease) -> bool {
    is_lntn_release(tool) || matches_release(tool, &RELEASE)
}

pub(crate) fn valid_id(id: &str) -> bool {
    onex_core::lntn::valid_cave_id(id)
}

pub(crate) fn valid_draft_id(id: &str) -> bool {
    id.strip_prefix("draft_").is_some_and(|tail| tail.len() == 26 &&
        tail.bytes().all(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&b)))
}

pub(crate) fn is_work_release(tool: &ToolRelease) -> bool {
    is_workflow_release(tool)
}

pub(crate) fn tools(config: &McpConfig) -> Value {
    let entry = |desc: &Value| json!({"name":desc["tool"],"description":desc["description"],"inputSchema":desc["inputSchema"]});
    let mut tools = vec![entry(&DESCRIPTOR)];
    if config.mode == McpMode::LntnDrafts { tools.push(entry(&DRAFT_DESCRIPTOR)); }
    if config.work { for desc in [&*WORK_CREATE, &*WORK_SUBMIT, &*WORK_START] { tools.push(entry(desc)); } }
    if config.session { for desc in [&*SESSION_LIST, &*SESSION_READ, &*SESSION_MESSAGE] { tools.push(entry(desc)); } }
    json!({"tools":tools})
}

pub(crate) async fn forward(origin: &str, token: &str, release: &str, session: &str, cave: &str, draft: Option<&str>)
    -> anyhow::Result<(reqwest::StatusCode, Value)> {
    let mut args = json!({"session_id":session,"release_id":release,"cave_id":cave});
    let endpoint = if let Some(id) = draft {
        args["draft_id"] = json!(id);
        "lntn/draft-inspect"
    } else { "cave-progress" };
    // Device control operations use the configured OneX origin directly.
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build()?;
    let mut reply = client.post(format!("{origin}/v1/edge/{endpoint}")).bearer_auth(token)
        .timeout(std::time::Duration::from_secs(8))
        .json(&args).send().await?;
    let status = reply.status();
    if !status.is_success() { return Ok((status, Value::Null)); }
    let mut body = Vec::new();
    while let Some(chunk) = reply.chunk().await? {
        anyhow::ensure!(body.len() + chunk.len() <= 128 * 1024, "oversized cave tool response");
        body.extend_from_slice(&chunk);
    }
    Ok((status,serde_json::from_slice(&body)?))
}

fn work_id(id: &str) -> bool {
    id.strip_prefix("wi_").is_some_and(|tail| tail.len() == 26 &&
        tail.bytes().all(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&b)))
}

fn work_input(action: WorkItemAction, arguments: &Value) -> Option<Value> {
    let object = arguments.as_object()?;
    let allowed: &[&str] = match action { WorkItemAction::Create => &["title", "body", "cave_id"], _ => &["work_item_id"] };
    if object.keys().any(|key| !allowed.contains(&key.as_str())) { return None; }
    match action {
        WorkItemAction::Create => {
            let title = object.get("title")?.as_str()?;
            if title.is_empty() || title.chars().count() > 160 { return None; }
            if object.get("body").is_some_and(|body| !body.is_string()) { return None; }
            let body = object.get("body").and_then(Value::as_str).unwrap_or("");
            if body.len() > 4096 { return None; }
            let mut input = json!({"title":title,"body":body});
            if let Some(cave) = object.get("cave_id") {
                if !cave.as_str().is_some_and(valid_id) { return None; }
                input["cave_id"] = cave.clone();
            }
            Some(input)
        }
        _ => {
            let id = object.get("work_item_id")?.as_str()?;
            work_id(id).then(|| json!({"work_item_id":id}))
        }
    }
}

pub(crate) async fn forward_work(origin: &str, token: &str, release: &str, session: &str,
    action: WorkItemAction, input: &Value) -> anyhow::Result<(reqwest::StatusCode, Value)> {
    let mut args = json!({"session_id":session,"release_id":release});
    let endpoint = match action {
        WorkItemAction::Create => {
            for (key, value) in input.as_object().into_iter().flatten() { args[key.as_str()] = value.clone(); }
            "work-items".to_string()
        }
        WorkItemAction::Submit => format!("work-items/{}/submit", input["work_item_id"].as_str().unwrap_or("")),
        WorkItemAction::Start => format!("work-items/{}/start", input["work_item_id"].as_str().unwrap_or("")),
    };
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build()?;
    let mut reply = client.post(format!("{origin}/v1/edge/{endpoint}")).bearer_auth(token)
        .timeout(std::time::Duration::from_secs(8))
        .json(&args).send().await?;
    let status = reply.status();
    if !status.is_success() { return Ok((status, Value::Null)); }
    let mut body = Vec::new();
    while let Some(chunk) = reply.chunk().await? {
        anyhow::ensure!(body.len() + chunk.len() <= 128 * 1024, "oversized work tool response");
        body.extend_from_slice(&chunk);
    }
    Ok((status,serde_json::from_slice(&body)?))
}

fn session_id(value: &str) -> bool {
    value.len() == 36 && value.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        && value.as_bytes().iter().enumerate().all(|(i, b)| *b == b'-' || !matches!(i, 8 | 13 | 18 | 23))
}

fn session_input(action: SessionAction, arguments: &Value) -> Option<Value> {
    let object = arguments.as_object()?;
    let allowed: &[&str] = match action {
        SessionAction::List => &["state", "workspace_id"],
        SessionAction::Read => &["session_id"],
        SessionAction::Message => &["session_id", "content", "mentions"],
    };
    if object.keys().any(|key| !allowed.contains(&key.as_str())) { return None; }
    match action {
        SessionAction::List => {
            let mut input = json!({});
            if let Some(state) = object.get("state") {
                if !matches!(state.as_str(), Some("running" | "ended")) { return None; }
                input["state"] = state.clone();
            }
            if let Some(workspace) = object.get("workspace_id") {
                if !workspace.as_str().is_some_and(|id| !id.is_empty() && id.len() <= 128) { return None; }
                input["workspace_id"] = workspace.clone();
            }
            Some(input)
        }
        SessionAction::Read => {
            let id = object.get("session_id")?.as_str()?;
            session_id(id).then(|| json!({"session_id":id}))
        }
        SessionAction::Message => {
            let id = object.get("session_id")?.as_str()?;
            if !session_id(id) { return None; }
            let content = object.get("content")?.as_str()?;
            if content.is_empty() || content.chars().count() > 4096 { return None; }
            let mut input = json!({"session_id":id,"content":content});
            if let Some(mentions) = object.get("mentions") {
                let list = mentions.as_array()?;
                if list.len() > 8 || !list.iter().all(|id| id.as_str().is_some_and(session_id)) { return None; }
                input["mentions"] = mentions.clone();
            }
            Some(input)
        }
    }
}

pub(crate) async fn forward_session(origin: &str, token: &str, release: &str, session: &str,
    action: SessionAction, input: &Value) -> anyhow::Result<(reqwest::StatusCode, Value)> {
    let mut args = json!({"session_id":session,"release_id":release});
    let endpoint = match action {
        SessionAction::List => {
            let mut query = String::new();
            for key in ["state", "workspace_id"] {
                if let Some(value) = input[key].as_str() {
                    query.push_str(if query.is_empty() { "?" } else { "&" });
                    query.push_str(&format!("{key}={}", url_encode(value)));
                }
            }
            format!("sessions{query}")
        }
        SessionAction::Read => format!("sessions/{}", input["session_id"].as_str().unwrap_or("")),
        SessionAction::Message => {
            args["content"] = input["content"].clone();
            if input["mentions"].is_array() { args["mentions"] = input["mentions"].clone(); }
            format!("sessions/{}/messages", input["session_id"].as_str().unwrap_or(""))
        }
    };
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build()?;
    let mut reply = client.post(format!("{origin}/v1/edge/{endpoint}")).bearer_auth(token)
        .timeout(std::time::Duration::from_secs(8))
        .json(&args).send().await?;
    let status = reply.status();
    if !status.is_success() { return Ok((status, Value::Null)); }
    let mut body = Vec::new();
    while let Some(chunk) = reply.chunk().await? {
        anyhow::ensure!(body.len() + chunk.len() <= 128 * 1024, "oversized session tool response");
        body.extend_from_slice(&chunk);
    }
    Ok((status,serde_json::from_slice(&body)?))
}

fn url_encode(value: &str) -> String {
    value.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
        other => format!("%{other:02X}"),
    }).collect()
}

pub(crate) async fn call(config: &McpConfig, params: &Value) -> Value {
    let name = params["name"].as_str().unwrap_or("");
    let arguments = &params["arguments"];
    let work = if config.work {
        [&*WORK_CREATE, &*WORK_SUBMIT, &*WORK_START].iter()
            .find(|desc| desc["tool"] == name).map(|_| match name {
                "lntn_work_create" => WorkItemAction::Create,
                "lntn_work_submit" => WorkItemAction::Submit,
                _ => WorkItemAction::Start,
            })
    } else { None };
    if let Some(action) = work {
        let Some(input) = work_input(action, arguments) else {
            return tool_error("请检查工作项参数。");
        };
        let request = Request::WorkItemTool { launch_id: config.launch_id.clone(), capability: config.capability.clone(),
            release_id: config.release_id.clone(), action, input };
        return match tokio::time::timeout(std::time::Duration::from_secs(12), ipc_call(config,request)).await {
            Ok(Ok(reply)) if reply["ok"] == true => json!({"content":[{"type":"text","text":reply["work"].to_string()}]}),
            Ok(Ok(reply)) => tool_error(reply["error"]["message"].as_str().unwrap_or("无法操作该工作项。")),
            _ => tool_error("无法连接当前受管会话。"),
        };
    }
    let session = if config.session {
        [&*SESSION_LIST, &*SESSION_READ, &*SESSION_MESSAGE].iter()
            .find(|desc| desc["tool"] == name).map(|_| match name {
                "list_sessions" => SessionAction::List,
                "read_session" => SessionAction::Read,
                _ => SessionAction::Message,
            })
    } else { None };
    if let Some(action) = session {
        let Some(input) = session_input(action, arguments) else {
            return tool_error("请检查会话参数。");
        };
        let request = Request::SessionTool { launch_id: config.launch_id.clone(), capability: config.capability.clone(),
            release_id: config.release_id.clone(), action, input };
        return match tokio::time::timeout(std::time::Duration::from_secs(12), ipc_call(config,request)).await {
            Ok(Ok(reply)) if reply["ok"] == true => json!({"content":[{"type":"text","text":reply["session"].to_string()}]}),
            Ok(Ok(reply)) => tool_error(reply["error"]["message"].as_str().unwrap_or("无法读取该会话。")),
            _ => tool_error("无法连接当前受管会话。"),
        };
    }
    let id = arguments["cave_id"].as_str().unwrap_or("");
    let count = arguments.as_object().map(|o| o.len());
    let draft = params["name"] == DRAFT_DESCRIPTOR["tool"] && config.mode == McpMode::LntnDrafts;
    let request = if draft {
        let draft_id = arguments["draft_id"].as_str().unwrap_or("");
        if !valid_id(id) || !valid_draft_id(draft_id) || count != Some(2) {
            return tool_error("请提供有效的洞天 ID 和草稿 ID。");
        }
        Request::LntnDraftInspect { launch_id: config.launch_id.clone(), capability: config.capability.clone(),
            release_id: config.release_id.clone(), cave_id: id.into(), draft_id: draft_id.into() }
    } else {
        if params["name"] != DESCRIPTOR["tool"] || !valid_id(id) || count != Some(1) {
            return tool_error("工具或洞天 ID 无效。");
        }
        Request::CaveProgress { launch_id: config.launch_id.clone(), capability: config.capability.clone(),
            release_id: config.release_id.clone(), cave_id: id.into() }
    };
    match tokio::time::timeout(std::time::Duration::from_secs(12), ipc_call(config,request)).await {
        Ok(Ok(reply)) if reply["ok"] == true => json!({"content":[{"type":"text","text":reply[if draft { "draft" } else { "progress" }].to_string()}]}),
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

    #[test]
    fn work_verbs_are_listed_only_for_a_qualified_workflow_release() {
        let config = |work, session| McpConfig { socket: "/tmp/onex.sock".into(), launch_id: "l".into(), capability: "c".into(),
            release_id: "tool_test".into(), name: "onex_lntn".into(), mode: McpMode::CaveProgress, work, session };
        let names = |value: &Value| value["tools"].as_array().unwrap().iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        assert_eq!(names(&tools(&config(false, false))), ["cave_progress"]);
        assert_eq!(names(&tools(&config(true, false))),
            ["cave_progress", "lntn_work_create", "lntn_work_submit", "lntn_work_start"]);
        assert_eq!(names(&tools(&config(false, true))),
            ["cave_progress", "list_sessions", "read_session", "send_session_message"]);
    }

    #[test]
    fn work_input_rejects_extra_or_malformed_arguments() {
        assert_eq!(work_input(WorkItemAction::Create, &json!({"title":"修好登录"})),
            Some(json!({"title":"修好登录","body":""})));
        assert_eq!(work_input(WorkItemAction::Create, &json!({"title":""})), None);
        assert_eq!(work_input(WorkItemAction::Create, &json!({"title":"x","owner_id":"u"})), None);
        assert_eq!(work_input(WorkItemAction::Create, &json!({"title":"x","cave_id":"cave"})), None);
        let id = "wi_01J2Z0R5Q8M3N4P6T7V9W0X1Y2";
        assert_eq!(work_input(WorkItemAction::Submit, &json!({"work_item_id":id})),
            Some(json!({"work_item_id":id})));
        assert_eq!(work_input(WorkItemAction::Start, &json!({"work_item_id":"wi_bad"})), None);
    }
}
