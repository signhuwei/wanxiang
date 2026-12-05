//! Member-initiated tools share the daemon's device credentials and current package check.
use crate::ipc::{Ipc, normalize_origin};
use reqwest::{Client, RequestBuilder};
use serde_json::Value;
use std::time::Duration;

pub(crate) struct DeviceClient {
    pub client: Client,
    pub origin: String,
    token: String,
    device: String,
}

impl DeviceClient {
    pub fn current(ipc: &Ipc, device: &str) -> Result<Self, Value> {
        let current = ipc
            .state
            .expected_device_id
            .read()
            .unwrap()
            .clone()
            .or_else(|| ipc.state.conn.lock().unwrap().device_id.clone());
        if current.as_deref() != Some(device) {
            return Err(super::ipc::err("conflict", "本机登录设备已变化"));
        }
        let Some(token) = ipc.state.token.borrow().clone() else {
            return Err(super::ipc::err("unauthenticated", "请先登录 OneX"));
        };
        let enabled = {
            let pool = ipc.state.pool_launch_config();
            let config = ipc.state.config.read().unwrap();
            let config = pool.as_ref().unwrap_or(&config);
            !config.policy_blocked && config.policy.as_ref().is_some_and(|p| p.summary.lntn_granted == Some(true))
        };
        if !enabled || !onex_core::lntn::is_initialized() {
            return Err(super::ipc::err("forbidden", "当前设备需要灵通签发和用户目录初始化"));
        }
        let Some(origin) = ipc.server_url.as_deref().and_then(normalize_origin) else {
            return Err(super::ipc::err("invalid", "缺少有效的 OneX 服务地址"));
        };
        let Ok(client) = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .build()
        else {
            return Err(super::ipc::err("internal", "无法创建服务连接"));
        };
        Ok(Self { client, origin, token, device: device.to_owned() })
    }

    pub async fn send(&self, command: RequestBuilder) -> Result<Value, Value> {
        let Ok(mut response) = command.bearer_auth(&self.token).header("X-OneX-Device-Id", &self.device).send().await
        else {
            return Err(super::ipc::err("upstream_error", "无法连接 OneX 服务"));
        };
        let status = response.status();
        let mut body = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) if body.len() + chunk.len() <= 256 * 1024 => body.extend_from_slice(&chunk),
                Ok(None) => break,
                _ => return Err(super::ipc::err("upstream_error", "服务响应过大或传输中断")),
            }
        }
        let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        if status.is_success() && payload.is_object() {
            return Ok(payload);
        }
        let error = &payload["error"];
        let mut reply = super::ipc::err(
            error["code"].as_str().unwrap_or("upstream_error"),
            error["message"].as_str().unwrap_or("灵通操作未完成"),
        );
        if let Some(reason) = error.pointer("/detail/reason").and_then(Value::as_str) {
            reply["error"]["detail"] = serde_json::json!({"reason":reason});
        }
        Err(reply)
    }
}
