use std::time::Duration;

use anyhow::{Result, ensure};
use onex_core::ipc::LntnDraftCommand as Command;
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};

use crate::ipc::{Ipc, normalize_origin};

fn request(client: &Client, origin: &str, operation: Command) -> Result<RequestBuilder> {
    let base = format!("{origin}/v1/edge/lntn/drafts");
    let detail = |id: &str| -> Result<String> {
        ensure!(
            id.strip_prefix("draft_")
                .is_some_and(|s| s.len() == 26 && s.bytes().all(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&b))),
            "无效的草稿 ID"
        );
        Ok(format!("{base}/{id}"))
    };
    Ok(match operation {
        Command::List { cursor, cave_id } => {
            client.get(&base).query(&[("limit", "30")]).query(&[("cursor", cursor), ("cave_id", cave_id)])
        }
        Command::Show { id } => client.get(detail(&id)?),
        Command::Create { key, fields } => {
            ensure!(
                !key.is_empty() && key.len() <= 128 && key.bytes().all(|b| b.is_ascii_graphic()),
                "重试键须为 1 至 128 个可打印 ASCII 字符"
            );
            client.post(base).header("Idempotency-Key", key).json(&fields)
        }
        Command::Edit { id, revision, mut changes } => {
            ensure!(
                !changes.is_empty()
                    && changes.keys().all(|k| matches!(
                        k.as_str(),
                        "assignee_id" | "title" | "description" | "cave_id" | "inspect_session_id"
                    )),
                "请提供可编辑的草稿字段"
            );
            changes.insert("revision".into(), json!(revision));
            client.patch(detail(&id)?).json(&changes)
        }
        Command::Submit { id, revision } => {
            client.post(format!("{}/submit", detail(&id)?)).json(&json!({"revision":revision}))
        }
    })
}

pub(crate) async fn execute(ipc: &Ipc, device: &str, operation: Command) -> Value {
    let _identity = ipc.identity_transition.lock().await;
    let current = ipc
        .state
        .expected_device_id
        .read()
        .unwrap()
        .clone()
        .or_else(|| ipc.state.conn.lock().unwrap().device_id.clone());
    if current.as_deref() != Some(device) {
        return super::ipc::err("conflict", "本机登录设备已变化");
    }
    let Some(token) = ipc.state.token.borrow().clone() else {
        return super::ipc::err("unauthenticated", "请先登录 OneX");
    };
    let enabled = {
        let pool = ipc.state.pool_launch_config();
        let config = ipc.state.config.read().unwrap();
        let config = pool.as_ref().unwrap_or(&config);
        !config.policy_blocked && config.policy.as_ref().is_some_and(|p| p.summary.lntn_granted == Some(true))
    };
    if !enabled || !onex_core::lntn::is_initialized() {
        return super::ipc::err("forbidden", "当前设备需要灵通签发和用户目录初始化");
    }
    let Some(origin) = ipc.server_url.as_deref().and_then(normalize_origin) else {
        return super::ipc::err("invalid", "缺少有效的 OneX 服务地址");
    };
    let Ok(client) = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
    else {
        return super::ipc::err("internal", "无法创建服务连接");
    };
    let command = match request(&client, &origin, operation) {
        Ok(req) => req,
        Err(error) => return super::ipc::err("invalid", &error.to_string()),
    };
    let Ok(mut response) = command.bearer_auth(&token).header("X-OneX-Device-Id", device).send().await else {
        return super::ipc::err("upstream_error", "无法连接 OneX 服务");
    };
    let status = response.status();
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if body.len() + chunk.len() <= 256 * 1024 => body.extend_from_slice(&chunk),
            Ok(None) => break,
            _ => return super::ipc::err("upstream_error", "服务响应过大或传输中断"),
        }
    }
    let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    if status.is_success() && payload.is_object() {
        return json!({"ok":true,"result":payload});
    }
    let error = &payload["error"];
    super::ipc::err(
        error["code"].as_str().unwrap_or("upstream_error"),
        error["message"].as_str().unwrap_or("草稿操作未完成"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scopes_queries_to_owner_endpoints_and_rejects_path_segments() {
        let client = Client::new();
        let base = "http://localhost";
        let list = request(&client, base, Command::List { cursor: Some("x&limit=1".into()), cave_id: None })
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(list.url().query(), Some("limit=30&cursor=x%26limit%3D1"));
        assert!(request(&client, base, Command::Show { id: "../secrets".into() }).is_err());
        let id = "draft_01ARZ3NDEKTSV4RRFFQ69G5FAV".to_owned();
        let changes = json!({"title":"Updated"}).as_object().unwrap().clone();
        let edit = request(&client, base, Command::Edit { id, revision: 2, changes }).unwrap().build().unwrap();
        let payload: Value = serde_json::from_slice(edit.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(payload, json!({"revision":2,"title":"Updated"}));
    }
}
