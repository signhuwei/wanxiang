//! Register an explicit workflow scope after verifying the actual cave on this Edge.
use std::path::Path;

use anyhow::{Context, Result, ensure};
use onex_core::directory::{Directory, DirectoryIdentity, root_hash, valid_child_name};
use onex_core::ipc::GngnScope;
use serde_json::{Value, json};

use crate::ipc::{Ipc, err};
use crate::lntn_client::DeviceClient;

fn verify_parent(cwd: &Directory, expected: &DirectoryIdentity) -> Result<Directory> {
    ensure!(expected.cave_id.is_some(), "父目录尚未绑定洞天");
    let parent = cwd.containing_cave()?;
    ensure!(parent.identity()? == *expected, "当前工作目录或其洞天绑定已更换，请重新确认");
    Ok(parent)
}

fn invalid(error: anyhow::Error) -> Value {
    err("invalid", &format!("{error:#}"))
}

pub(crate) async fn start(ipc: &Ipc, device: &str, cwd: &Path, expected: DirectoryIdentity, scope: GngnScope) -> Value {
    let _identity = ipc.identity_transition.lock().await;
    let result = async {
        let device = DeviceClient::current(ipc, device)?;
        let cwd = Directory::open(cwd).map_err(invalid)?;
        let parent = verify_parent(&cwd, &expected).map_err(invalid)?;
        let parent_id = expected.cave_id.as_deref().ok_or_else(|| err("invalid", "父洞天 ID 无效"))?;
        let mut body = json!(scope);
        body["parent_cave_id"] = json!(parent_id);
        body["parent_root_hash"] = json!(expected.root_hash);
        body["parent_directory_id"] = json!(expected.directory_id);
        let endpoint = format!("{}/v1/edge/lntn/gngn", device.origin);
        let mut child_guard = None;
        if let GngnScope::Task { child_name } = scope {
            if !valid_child_name(&child_name) {
                return Err(err("invalid", "请输入可显示的单级子目录名"));
            }
            let hash = root_hash(&parent.path().join(&child_name)).context("子目录路径格式无效").map_err(invalid)?;
            body["child_root_hash"] = json!(hash);
            let receipt = device.send(device.client.post(format!("{endpoint}/prepare")).json(&body)).await?;
            let child_id = receipt["cave_id"].as_str().filter(|c| *c != parent_id && onex_core::lntn::valid_cave_id(c));
            let (Some(child_id), Some(active)) = (child_id, receipt["enabled"].as_bool()) else {
                return Err(err("upstream_error", "服务没有返回有效的小洞天身份"));
            };
            if receipt["parent_cave_id"] != parent_id {
                return Err(err("conflict", "服务返回的父洞天与所选位置不符"));
            }
            verify_parent(&cwd, &expected).map_err(invalid)?;
            let child = parent.workflow_child(&child_name, parent_id, child_id, active).map_err(invalid)?;
            let identity = child.identity().map_err(invalid)?;
            if identity.root_hash != hash || identity.cave_id.as_deref() != Some(child_id) {
                return Err(err("conflict", "小洞天的位置或绑定已经更换"));
            }
            body["directory_id"] = json!(identity.directory_id);
            body["cave_id"] = json!(child_id);
            child_guard = Some((child, child_id.to_owned()));
        }
        verify_parent(&cwd, &expected).map_err(invalid)?;
        if let Some((child, cave)) = &child_guard {
            child.exact_cave(cave).map_err(invalid)?;
        }
        device.send(device.client.post(format!("{endpoint}/start")).json(&body)).await
    }
    .await;
    match result {
        Ok(receipt) => json!({"ok":true,"result":receipt}),
        Err(mut error) => {
            let message = match error.pointer("/error/detail/reason").and_then(Value::as_str) {
                Some("bound_parent_cave_required") => Some("请在本设备已登记并绑定父洞天的目录中启动共工"),
                Some("workflow_disabled") => {
                    Some("此小洞天的共工已停用。如需重新启用，请由创建者进入小洞天并运行 onex lntn gngn start --cave")
                }
                Some("parent_directory_changed" | "child_location_in_use") => {
                    Some("当前目录的身份与登记位置不符，请核对工作区")
                }
                _ => None,
            };
            if let Some(message) = message {
                error["error"]["message"] = json!(message);
            }
            error
        }
    }
}
