// Native F3 route-rotation fixture. The integration run is currently
// ENV-BLOCKED when the native runner waits for metered lease settlement.
use std::{path::PathBuf, sync::Arc, time::Duration};

use onexd::{
    outbox::Outbox,
    route_apply::{Scope, Store},
    router::Router,
    secret::DeviceKey,
    state::{LaunchBinding, State},
    ws::{self, WsOptions},
};
use serde_json::json;
use tokio::time::{sleep, timeout};
use tokio_util::sync::CancellationToken;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let [_, url, dir] = args.as_slice() else { anyhow::bail!("expected fixture WS URL and state directory") };
    let dir = PathBuf::from(dir);
    let scope = Scope::new(url, "ten_demo", "usr_lin", "dev_lin").unwrap();
    let outbox = Arc::new(Outbox::open(&dir.join("outbox.sqlite"))?);
    let store = Arc::new(Store::open(&dir.join("route_apply.sqlite"))?);
    let state = Arc::new(State { device_key: DeviceKey::from_bytes([7; 32]), ..Default::default() });
    state.replace_token(Some("fixture-device-token".into()));
    let opts = WsOptions::new(url)
        .with_route_pool_for_isolated_test(store.clone())
        .with_route_pool_leases_for_isolated_test()
        .with_route_pool_execution_for_isolated_test();
    let cancel = CancellationToken::new();
    let connection = tokio::spawn(ws::run(opts, state.clone(), outbox, cancel.clone()));
    let result = timeout(Duration::from_secs(15), async {
        let lease = loop {
            if let Some(lease) = store.accepted_pool_lease(&scope)? {
                break lease;
            }
            sleep(Duration::from_millis(10)).await;
        };
        let launch_token = "fixture-launch-token";
        state.launch_tokens.write().unwrap().insert(
            launch_token.into(),
            LaunchBinding {
                delegation: None,
                session_id: "ses_route_rotation".into(),
                agent: "codex".into(),
                release_id: Some("rel_codex".into()),
                approved_model: Some("model-m".into()),
                first_native_session: None,
            },
        );
        let client = reqwest::Client::builder().no_proxy().build()?;
        let (usage, _legacy_usage) = tokio::sync::mpsc::unbounded_channel();
        let router = Router::new(state, "fixture-local-token".into(), client.clone(), usage)
            .with_route_pool_execution(store.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let http = tokio::spawn(async move { axum::serve(listener, router.app()).await });
        let response = client
            .post(format!("http://{addr}/v1/responses"))
            .bearer_auth(launch_token)
            .json(&json!({
                "model": "model-m",
                "input": "route rotation fixture",
                "max_output_tokens": 100
            }))
            .send()
            .await;
        http.abort();
        let response = response?;
        let status = response.status().as_u16();
        let body: serde_json::Value = response.json().await?;
        let receipt = store.route_usage_for_lease(&scope, &lease.lease_id)?.and_then(|(_, row, _)| row);
        Ok::<_, anyhow::Error>(json!({
            "status": status,
            "body": body,
            "receipt": receipt
        }))
    })
    .await;
    cancel.cancel();
    connection.await?;
    println!("{}", result??);
    Ok(())
}
