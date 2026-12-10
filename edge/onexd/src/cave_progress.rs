use std::sync::LazyLock;

use sha2::{Digest, Sha256};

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

pub(crate) fn work_input(action: WorkItemAction, arguments: &Value) -> Option<Value> {
    let object = arguments.as_object()?;
    if action != WorkItemAction::Create {
        let id = object.get("work_item_id")?.as_str()?;
        return (object.len() == 1 && work_id(id)).then(|| json!({"work_item_id":id}));
    }
    if object.keys().any(|key| !matches!(key.as_str(), "title" | "body" | "cave_id")) {
        return None;
    }
    let title = object.get("title")?.as_str()?;
    if title.trim().is_empty() || title.encode_utf16().count() > 160 || title.contains('\0') {
        return None;
    }
    let body = match object.get("body") {
        Some(body) => body.as_str()?,
        None => "",
    };
    if body.encode_utf16().count() > 4096 || body.contains('\0') {
        return None;
    }
    let mut input = json!({"title":title,"body":body});
    if let Some(cave) = object.get("cave_id") {
        if !cave.as_str().is_some_and(valid_id) { return None; }
        input["cave_id"] = cave.clone();
    }
    Some(input)
}

fn work_idempotency_key(action: WorkItemAction, session: &str, input: &Value) -> Option<String> {
    let (action, identity) = match action {
        // Create: SHA-256(session + normalized input); 201 is first create, 200 is replay.
        WorkItemAction::Create => ("lntn_work_create", input),
        // Submit: SHA-256(session + action + work_item_id); both first write and replay are 200.
        WorkItemAction::Submit => ("lntn_work_submit", input.get("work_item_id")?),
        // Start: SHA-256(session + action + work_item_id); both first start and replay are 200.
        WorkItemAction::Start => ("lntn_work_start", input.get("work_item_id")?),
    };
    let digest = Sha256::digest(serde_json::to_vec(&(action, session, identity)).ok()?);
    Some(format!("edge:{digest:x}"))
}

/// Edge↔Server contract for the three managed work-item writes:
///
/// * `Create` derives `Idempotency-Key` from the normalized `(session, input)` pair
///   and sends the same value in the legacy `idempotency_key` body field. The first
///   write returns `201 Created`; a retry with the same key and input returns `200 OK`
///   and the same `work_item_id`.
/// * `Submit` and `Start` derive stable keys from `(session, action, work_item_id)`.
///   Both the first response and a replay are `200 OK`; the response must still name
///   the requested work item. The key is never regenerated between retries.
/// * `Start` additionally sends the `workspace_id` read from the managed session and
///   accepts the response only when both `launch` and persisted `location` agree with
///   that workspace and the authenticated device. This prevents a successful response
///   for a different execution location from being exposed to the tool caller.
pub(crate) async fn forward_work(origin: &str, token: &str, release: &str, session: &str,
    action: WorkItemAction, input: &Value, workspace_id: Option<&str>) -> anyhow::Result<(reqwest::StatusCode, Value)> {
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build()?;
    tool_response(work_request(&client, origin, token, release, session, action, input, workspace_id)?).await
}

fn work_request(
    client: &reqwest::Client,
    origin: &str,
    token: &str,
    release: &str,
    session: &str,
    action: WorkItemAction,
    input: &Value,
    workspace_id: Option<&str>,
) -> anyhow::Result<reqwest::RequestBuilder> {
    let mut args = json!({"session_id":session,"release_id":release});
    let endpoint = match action {
        WorkItemAction::Create => {
            for key in ["title", "body", "cave_id"] {
                if let Some(value) = input.get(key) {
                    args[key] = value.clone();
                }
            }
            "work-items".to_owned()
        }
        WorkItemAction::Submit => format!("work-items/{}/submit", input["work_item_id"].as_str().unwrap_or("")),
        WorkItemAction::Start => {
            let workspace_id = workspace_id.filter(|id| !id.is_empty())
                .ok_or_else(|| anyhow::anyhow!("missing managed session workspace"))?;
            args["workspace_id"] = json!(workspace_id);
            format!("work-items/{}/start", input["work_item_id"].as_str().unwrap_or(""))
        }
    };
    let key = work_idempotency_key(action, session, input)
        .ok_or_else(|| anyhow::anyhow!("unable to build work-item idempotency key"))?;
    if action == WorkItemAction::Create {
        // Retain the body field until all managed Server versions read the header.
        args["idempotency_key"] = json!(key);
    }
    Ok(client.post(format!("{origin}/v1/edge/{endpoint}"))
        .bearer_auth(token)
        .header("Idempotency-Key", key)
        .json(&args))
}

pub(crate) fn work_status_accepted(action: WorkItemAction, status: reqwest::StatusCode) -> bool {
    match action {
        WorkItemAction::Create => matches!(status, reqwest::StatusCode::OK | reqwest::StatusCode::CREATED),
        WorkItemAction::Submit | WorkItemAction::Start => status == reqwest::StatusCode::OK,
    }
}

pub(crate) fn work_receipt(
    action: WorkItemAction,
    input: &Value,
    detail: &Value,
    start_location: Option<(&str, &str)>,
) -> bool {
    let Some(id) = detail["id"].as_str().filter(|id| work_id(id)) else {
        return false;
    };
    if detail["owner_id"].as_str().is_none() || detail["owner_id"] != detail["executor_id"] {
        return false;
    }
    if action != WorkItemAction::Create && detail["id"] != input["work_item_id"] {
        return false;
    }
    match action {
        WorkItemAction::Create => detail["status"].is_string(),
        WorkItemAction::Submit => matches!(detail["status"].as_str(), Some("submitted" | "running")),
        WorkItemAction::Start => start_location.is_some_and(|(workspace_id, device_id)| {
            let launch = &detail["launch"];
            let location = &detail["location"];
            detail["status"] == "running"
                && launch["work_item_id"] == id
                && launch["workspace_id"] == workspace_id
                && launch["device_id"] == device_id
                && location["workspace_id"] == workspace_id
                && location["device_id"] == device_id
        }),
    }
}

async fn tool_response(request: reqwest::RequestBuilder) -> anyhow::Result<(reqwest::StatusCode, Value)> {
    let mut reply = request.timeout(std::time::Duration::from_secs(8)).send().await?;
    let status = reply.status();
    if !status.is_success() { return Ok((status, Value::Null)); }
    let mut body = Vec::new();
    while let Some(chunk) = reply.chunk().await? {
        anyhow::ensure!(body.len() + chunk.len() <= 128 * 1024, "oversized managed tool response");
        body.extend_from_slice(&chunk);
    }
    Ok((status, serde_json::from_slice(&body)?))
}

fn session_id(value: &str) -> bool {
    value.len() == 36 && value.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        && value.bytes().enumerate().all(|(i, b)| (b == b'-') == matches!(i, 8 | 13 | 18 | 23))
}

pub(crate) fn session_input(action: SessionAction, arguments: &Value) -> Option<Value> {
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
            if content.trim().is_empty() || content.encode_utf16().count() > 4096 { return None; }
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

pub(crate) async fn forward_session(
    origin: &str,
    token: &str,
    release: &str,
    session: &str,
    action: SessionAction,
    input: &Value,
) -> anyhow::Result<(reqwest::StatusCode, Value)> {
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build()?;
    tool_response(session_request(&client, origin, release, session, action, input).bearer_auth(token)).await
}

fn session_request(
    client: &reqwest::Client,
    origin: &str,
    release: &str,
    session: &str,
    action: SessionAction,
    input: &Value,
) -> reqwest::RequestBuilder {
    let base = format!("{origin}/v1/edge/sessions");
    let auth = [("session_id", session), ("release_id", release)];
    let target = input["session_id"].as_str().unwrap_or_default();
    match action {
        SessionAction::List => {
            let mut request = client.get(base).query(&auth);
            for key in ["state", "workspace_id"] {
                if let Some(value) = input[key].as_str() {
                    request = request.query(&[(key, value)]);
                }
            }
            request
        }
        SessionAction::Read => client.get(format!("{base}/{target}")).query(&auth),
        SessionAction::Message => {
            let mut body = json!({"session_id":session,"release_id":release,"content":input["content"]});
            if let Some(mentions) = input.get("mentions") {
                body["mentions"] = mentions.clone();
            }
            client.post(format!("{base}/{target}/messages")).json(&body)
        }
    }
}

pub(crate) fn session_receipt(action: SessionAction, input: &Value, caller: &str, mut detail: Value) -> Option<Value> {
    let state_valid = |state: &Value| matches!(state.as_str(), Some("running" | "ended"));
    match action {
        SessionAction::List => {
            if detail["session_id"] != caller || !detail["items"].as_array()?.iter().all(|item| state_valid(&item["state"])) {
                return None;
            }
        }
        SessionAction::Read => {
            if detail["id"] != input["session_id"] || !state_valid(&detail["state"]) {
                return None;
            }
            if detail["state"] == "running" {
                detail["answer"] = Value::Null;
            }
        }
        SessionAction::Message => {
            if detail["target"]["session_id"] != input["session_id"]
                || detail["message"]["to_session"] != input["session_id"]
                || !detail["message"]["id"].is_string()
                || !state_valid(&detail["target"]["state"])
            {
                return None;
            }
        }
    }
    Some(detail)
}

fn session_result(action: SessionAction, detail: &Value) -> Value {
    let status = match action {
        SessionAction::Read if detail["state"] == "running" => Some("该会话还在跑。"),
        SessionAction::Message if detail["target"]["state"] == "running" => Some("留言已送达，对方会话还在跑。"),
        _ => None,
    };
    let mut content = vec![json!({"type":"text","text":detail.to_string()})];
    if let Some(status) = status {
        content.insert(0, json!({"type":"text","text":status}));
    }
    json!({"content":content})
}

pub(crate) async fn call(config: &McpConfig, params: &Value) -> Value {
    let name = params["name"].as_str().unwrap_or("");
    let empty = json!({});
    let arguments = params.get("arguments").unwrap_or(&empty);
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
            Ok(Ok(reply)) if reply["ok"] == true => session_result(action, &reply["session"]),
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
    use axum::{extract::State, http::{HeaderMap, StatusCode as AxumStatusCode, Uri}, Json, Router};
    use std::sync::{Arc, Mutex};
    use tokio::net::TcpListener;

    #[derive(Clone, Debug)]
    struct WorkReplayCall {
        path: String,
        key: String,
        body: Value,
    }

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
        assert_eq!(work_input(WorkItemAction::Create, &json!({"title":"  "})), None);
        assert_eq!(work_input(WorkItemAction::Create, &json!({"title":"x","body":"\0"})), None);
        let id = "wi_01J2Z0R5Q8M3N4P6T7V9W0X1Y2";
        assert_eq!(work_input(WorkItemAction::Submit, &json!({"work_item_id":id})),
            Some(json!({"work_item_id":id})));
        assert_eq!(work_input(WorkItemAction::Start, &json!({"work_item_id":"wi_bad"})), None);
    }

    #[test]
    fn work_receipts_are_bound_to_the_requested_item_and_owner() {
        let id = "wi_01J2Z0R5Q8M3N4P6T7V9W0X1Y2";
        let base = |status| json!({"id":id,"owner_id":"usr_a","executor_id":"usr_a","status":status});
        let input = json!({"work_item_id":id});
        assert!(work_receipt(WorkItemAction::Create, &json!({}), &base("draft"), None));
        assert!(work_receipt(WorkItemAction::Submit, &input, &base("submitted"), None));
        assert!(work_receipt(WorkItemAction::Submit, &input, &base("running"), None));

        let mut started = json!({"id":id,"owner_id":"usr_a","executor_id":"usr_a","status":"running",
            "location":{"workspace_id":"wsp_a","device_id":"dev_a"},
            "launch":{"work_item_id":id,"workspace_id":"wsp_a","device_id":"dev_a"}});
        let expected = Some(("wsp_a", "dev_a"));
        assert!(work_receipt(WorkItemAction::Start, &input, &started, expected));
        assert!(!work_receipt(WorkItemAction::Start, &input, &started, Some(("wsp_b", "dev_a"))));
        assert!(!work_receipt(WorkItemAction::Start, &input, &started, Some(("wsp_a", "dev_b"))));
        assert!(!work_receipt(WorkItemAction::Start, &input, &base("running"), expected));
        started["location"]["workspace_id"] = json!("wsp_b");
        assert!(!work_receipt(WorkItemAction::Start, &input, &started, expected));
    }

    #[test]
    fn work_request_sends_header_key_and_create_compatibility_field() {
        let client = reqwest::Client::new();
        let create = work_request(&client, "https://example.test", "token", "release", "session-a",
            WorkItemAction::Create, &json!({"title":"title","body":"body"}), None).unwrap().build().unwrap();
        let create_key = create.headers().get("Idempotency-Key").unwrap().to_str().unwrap();
        let create_body: Value = serde_json::from_slice(create.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(create_body["idempotency_key"], create_key);
        assert_eq!(create_body["session_id"], "session-a");

        let id = "wi_01J2Z0R5Q8M3N4P6T7V9W0X1Y2";
        for action in [WorkItemAction::Submit, WorkItemAction::Start] {
            let workspace = (action == WorkItemAction::Start).then_some("wsp_a");
            let request = work_request(&client, "https://example.test", "token", "release", "session-a",
                action, &json!({"work_item_id":id}), workspace).unwrap().build().unwrap();
            assert!(request.headers().contains_key("Idempotency-Key"));
            let body: Value = serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
            assert_eq!(body["session_id"], "session-a");
            assert_eq!(body["release_id"], "release");
            if action == WorkItemAction::Start {
                assert_eq!(body["workspace_id"], "wsp_a");
            } else {
                assert!(body.get("workspace_id").is_none());
            }
        }
    }

    #[tokio::test]
    async fn work_actions_accept_first_and_replayed_http_receipts() {
        let calls: Arc<Mutex<Vec<WorkReplayCall>>> = Arc::new(Mutex::new(Vec::new()));
        let handler_calls = calls.clone();
        let app = Router::new().fallback(
            move |State(calls): State<Arc<Mutex<Vec<WorkReplayCall>>>>,
                  headers: HeaderMap, uri: Uri, Json(body): Json<Value>| async move {
                let key = headers["Idempotency-Key"].to_str().unwrap().to_owned();
                let path = uri.path().to_owned();
                let replay = {
                    let mut calls = calls.lock().unwrap();
                    let replay = calls.iter().any(|call| call.path == path);
                    calls.push(WorkReplayCall { path: path.clone(), key, body });
                    replay
                };
                let id = "wi_01J2Z0R5Q8M3N4P6T7V9W0X1Y2";
                let detail = if path.ends_with("/submit") {
                    json!({"id":id,"owner_id":"usr_a","executor_id":"usr_a","status":"submitted"})
                } else if path.ends_with("/start") {
                    json!({"id":id,"owner_id":"usr_a","executor_id":"usr_a","status":"running",
                        "location":{"workspace_id":"wsp_a","device_id":"dev_a"},
                        "launch":{"work_item_id":id,"workspace_id":"wsp_a","device_id":"dev_a"}})
                } else {
                    json!({"id":id,"owner_id":"usr_a","executor_id":"usr_a","status":"draft"})
                };
                let status = if path.ends_with("/work-items") && !replay {
                    AxumStatusCode::CREATED
                } else {
                    AxumStatusCode::OK
                };
                (status, Json(detail))
            }
        ).with_state(handler_calls);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let id = "wi_01J2Z0R5Q8M3N4P6T7V9W0X1Y2";
        let create_input = json!({"title":"title","body":"body"});
        let (status, first_create) = forward_work(&origin, "token", "release", "session-a",
            WorkItemAction::Create, &create_input, None).await.unwrap();
        assert_eq!(status, reqwest::StatusCode::CREATED);
        assert!(work_status_accepted(WorkItemAction::Create, status));
        let (status, replay_create) = forward_work(&origin, "token", "release", "session-a",
            WorkItemAction::Create, &create_input, None).await.unwrap();
        assert_eq!(status, reqwest::StatusCode::OK);
        assert!(work_status_accepted(WorkItemAction::Create, status));
        assert_eq!(first_create["id"], replay_create["id"]);

        let transition = json!({"work_item_id":id});
        for action in [WorkItemAction::Submit, WorkItemAction::Start] {
            let location = (action == WorkItemAction::Start).then_some("wsp_a");
            let (status, first) = forward_work(&origin, "token", "release", "session-a", action,
                &transition, location).await.unwrap();
            assert_eq!(status, reqwest::StatusCode::OK);
            assert!(work_status_accepted(action, status));
            let (status, replay) = forward_work(&origin, "token", "release", "session-a", action,
                &transition, location).await.unwrap();
            assert_eq!(status, reqwest::StatusCode::OK);
            assert!(work_status_accepted(action, status));
            assert_eq!(first["id"], replay["id"]);
            if action == WorkItemAction::Start {
                assert!(work_receipt(action, &transition, &replay, Some(("wsp_a", "dev_a"))));
            } else {
                assert!(work_receipt(action, &transition, &replay, None));
            }
        }
        server.abort();

        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 6);
        for pair in calls.chunks_exact(2) {
            assert_eq!(pair[0].path, pair[1].path);
            assert_eq!(pair[0].key, pair[1].key);
            assert_eq!(pair[0].body, pair[1].body);
        }
        let create = &calls[0];
        assert_eq!(create.body["idempotency_key"], create.key);
        assert_eq!(calls[4].body["workspace_id"], "wsp_a");
    }

    #[test]
    fn work_action_idempotency_keys_are_stable_and_scoped() {
        let id = "wi_01J2Z0R5Q8M3N4P6T7V9W0X1Y2";
        let create = json!({"title":"title","body":"body"});
        let create_key = work_idempotency_key(WorkItemAction::Create, "session-a", &create).unwrap();
        assert_eq!(create_key, work_idempotency_key(WorkItemAction::Create, "session-a", &create).unwrap());
        assert_ne!(create_key, work_idempotency_key(WorkItemAction::Create, "session-b", &create).unwrap());

        let start = json!({"work_item_id":id});
        let start_key = work_idempotency_key(WorkItemAction::Start, "session-a", &start).unwrap();
        assert_eq!(start_key, work_idempotency_key(WorkItemAction::Start, "session-a", &start).unwrap());
        assert_ne!(start_key, work_idempotency_key(WorkItemAction::Submit, "session-a", &start).unwrap());
        assert_ne!(start_key, work_idempotency_key(WorkItemAction::Start, "session-b", &start).unwrap());
        let other_item = json!({"work_item_id":"wi_01J2Z0R5Q8M3N4P6T7V9W0X1Y3"});
        assert_ne!(start_key, work_idempotency_key(WorkItemAction::Start, "session-a", &other_item).unwrap());
        assert!(work_idempotency_key(WorkItemAction::Start, "session-a", &json!({})).is_none());
        assert!(work_status_accepted(WorkItemAction::Create, reqwest::StatusCode::CREATED));
        assert!(work_status_accepted(WorkItemAction::Create, reqwest::StatusCode::OK));
        assert!(work_status_accepted(WorkItemAction::Submit, reqwest::StatusCode::OK));
        assert!(!work_status_accepted(WorkItemAction::Submit, reqwest::StatusCode::CREATED));
        assert!(work_status_accepted(WorkItemAction::Start, reqwest::StatusCode::OK));
        assert!(!work_status_accepted(WorkItemAction::Start, reqwest::StatusCode::CREATED));
    }

    #[test]
    fn session_routes_are_get_for_reads_and_running_receipts_stay_running() {
        let client = reqwest::Client::new();
        let session = "11111111-1111-4111-8111-111111111111";
        let release = "tool_release";
        let list = session_request(&client, "https://example.test", release, session, SessionAction::List,
            &json!({"state":"running","workspace_id":"wsp_a&b"})).build().unwrap();
        assert_eq!(list.method(), reqwest::Method::GET);
        assert_eq!(list.url().query_pairs().find(|(key, _)| key == "state").unwrap().1, "running");
        let read = session_request(&client, "https://example.test", release, session, SessionAction::Read,
            &json!({"session_id":session})).build().unwrap();
        assert_eq!(read.method(), reqwest::Method::GET);
        let detail = json!({"id":session,"state":"running","answer":"stale"});
        let normalized = session_receipt(SessionAction::Read, &json!({"session_id":session}), session, detail).unwrap();
        assert_eq!(normalized["answer"], Value::Null);
        assert!(session_input(SessionAction::Message, &json!({"session_id":session,"content":"  "})).is_none());
    }
}
