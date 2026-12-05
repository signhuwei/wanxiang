use anyhow::{Result, ensure};
use onex_core::ipc::LntnDraftCommand as Command;
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};

use crate::ipc::Ipc;
use crate::lntn_client::DeviceClient;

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
    let device = match DeviceClient::current(ipc, device) {
        Ok(device) => device,
        Err(e) => return e,
    };
    let command = match request(&device.client, &device.origin, operation) {
        Ok(req) => req,
        Err(error) => return super::ipc::err("invalid", &error.to_string()),
    };
    match device.send(command).await {
        Ok(payload) => json!({"ok":true,"result":payload}),
        Err(e) => e,
    }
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
