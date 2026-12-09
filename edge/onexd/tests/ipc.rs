use std::sync::{Arc, Mutex};
use std::time::Duration;

use onex_core::transport;
use onexd::credentials::{CredentialStore, DeviceCredentials};
use onexd::ipc::{self, Ipc};
use onexd::outbox::{Kind, Outbox};
use onexd::state::State;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

const T: Duration = Duration::from_secs(5);

/// 测试用凭据存储：和真实 Keychain 行为一致（保存/清除/找不到），但不碰系统钥匙串。
#[derive(Default)]
struct FakeCredentials(Mutex<Option<DeviceCredentials>>);

impl CredentialStore for FakeCredentials {
    fn load(&self) -> anyhow::Result<Option<DeviceCredentials>> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn save(&self, creds: &DeviceCredentials) -> anyhow::Result<()> {
        *self.0.lock().unwrap() = Some(creds.clone());
        Ok(())
    }
    fn clear(&self) -> anyhow::Result<()> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

struct Client {
    r: BufReader<transport::ReadHalf>,
    w: transport::WriteHalf,
}

impl Client {
    async fn connect(path: &std::path::Path) -> Self {
        let (r, w) = transport::connect(path).await.unwrap().into_split();
        Self { r: BufReader::new(r), w }
    }

    async fn call(&mut self, line: &str) -> Value {
        self.w.write_all(format!("{line}\n").as_bytes()).await.unwrap();
        let mut s = String::new();
        timeout(T, self.r.read_line(&mut s)).await.unwrap().unwrap();
        serde_json::from_str(&s).unwrap()
    }
}

#[tokio::test]
async fn instance_query_reads_persisted_status_for_exact_generation() {
    use onex_core::bus_inbox::InstanceStatus;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("onexd.sock");
    let db = dir.path().join("edge.sqlite");
    let outbox = Outbox::open(&db).unwrap();
    outbox.record_instance("cmd_c3", 7, "ins_c3", InstanceStatus::Starting).unwrap();
    drop(outbox);

    let outbox = Arc::new(Outbox::open(&db).unwrap());
    let shutdown = CancellationToken::new();
    let listener = ipc::bind(&path).await.unwrap();
    let srv = Arc::new(Ipc {
        state: Arc::new(State::default()),
        outbox: outbox.clone(),
        router_addr: None,
        server_url: None,
        launch: None,
        credentials: None,
        identity_transition: Default::default(),
        shutdown: shutdown.clone(),
    });
    let task = tokio::spawn(ipc::serve(listener, path.clone(), srv));
    let mut client = Client::connect(&path).await;
    let query = |cmd, generation| json!({"cmd":"instance.query", "command_id":cmd, "generation":generation}).to_string();
    assert_eq!(client.call(&query("cmd_c3", 7)).await, json!({"status":"starting"}));
    assert_eq!(client.call(&query("cmd_c3", 8)).await, json!({"status":"not_found"}));
    assert_eq!(client.call(&query("cmd_missing", 7)).await, json!({"status":"not_found"}));
    assert!(outbox.record_instance("cmd_c3", 7, "ins_other", InstanceStatus::Running).is_err());
    outbox.record_instance("cmd_c3", 7, "ins_c3", InstanceStatus::Running).unwrap();
    assert!(outbox.record_instance("cmd_c3", 7, "ins_c3", InstanceStatus::Starting).is_err());
    assert_eq!(client.call(&query("cmd_c3", 7)).await, json!({"status":"running"}));
    shutdown.cancel();
    timeout(T, task).await.unwrap().unwrap();
}

#[tokio::test]
async fn status_login_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("onexd.sock");
    let state = Arc::new(State::default());
    let outbox = Arc::new(Outbox::open(&dir.path().join("o.sqlite")).unwrap());
    outbox.append(Kind::Events, json!({})).unwrap();
    let shutdown = CancellationToken::new();
    let listener = ipc::bind(&path).await.unwrap();

    // Unix：socket 文件权限 0600。Windows 具名管道没有对应的文件系统权限位，
    // ACL 收紧的校验见 `transport` 模块自己的裸指针封装，这里不是跨平台契约，不重复断言。
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }

    // 第二个实例不能抢同一个 socket/管道
    assert!(ipc::bind(&path).await.is_err());

    let srv = Arc::new(Ipc {
        state: state.clone(),
        outbox: outbox.clone(),
        router_addr: Some("127.0.0.1:1".into()),
        server_url: Some("http://127.0.0.1:2".into()),
        launch: Some(ipc::LaunchCtx::new(dir.path().to_path_buf(), reqwest::Client::new())),
        credentials: None,
        identity_transition: Default::default(),
        shutdown: shutdown.clone(),
    });
    let task = tokio::spawn(ipc::serve(listener, path.clone(), srv));

    let mut c = Client::connect(&path).await;
    let s = c.call(r#"{"cmd":"status"}"#).await;
    assert_eq!(s["ok"], true);
    assert_eq!(s["logged_in"], false);
    assert_eq!(s["ws"], "idle");
    assert_eq!(s["outbox_last_seq"], 1);
    assert_eq!(s["router_addr"], "127.0.0.1:1");

    let r = c.call(r#"{"cmd":"login","token":"  "}"#).await;
    assert_eq!(r["error"]["code"], "invalid");
    let r = c.call(r#"{"cmd":"login","token":"dev_tok"}"#).await;
    assert_eq!(r, json!({"ok": true}));
    assert_eq!(state.token.borrow().as_deref(), Some("dev_tok"));
    assert_eq!(c.call(r#"{"cmd":"status"}"#).await["logged_in"], true);

    let legacy = c.call(r#"{"cmd":"launch_delegated_codex","delegation_id":"sdg_00000000000000000000000001","cwd":"/","env":{},"private_stdin":true}"#).await;
    assert_eq!(legacy["error"]["code"], "invalid");
    assert!(legacy["error"]["message"].as_str().unwrap().contains("新版 CLI"));

    // 只暴露公钥，与 daemon 内存里的私钥对应
    let d = c.call(r#"{"cmd":"device_info"}"#).await;
    assert_eq!(d["public_key"], state.device_key.public_b64());
    assert_eq!(d["server_url"], "http://127.0.0.1:2");
    assert_eq!(d.as_object().unwrap().len(), 3);

    // 受管启动：只用 Server 下发的精确模型名。`prepare()` 只校验 program 是绝对路径、把它和
    // PATH 原样写进策略文件，从不实际执行它，所以这里用什么路径字符串不影响测试意图，只要在目标
    // 平台上语法合法（Windows 的"绝对"要求盘符根）。
    #[cfg(unix)]
    let (program, path_env) = ("/bin/echo", "/usr/bin");
    #[cfg(windows)]
    let (program, path_env) = (r"C:\Windows\System32\cmd.exe", r"C:\Windows\System32");
    let cwd = dir.path().to_string_lossy().to_string();
    let launch = |model: Option<&str>| {
        json!({"cmd":"launch","agent":"claude-code","program":program,"cwd":cwd,"env":{"PATH":path_env,"SECRET":"x"},"model":model})
            .to_string()
    };
    assert_eq!(c.call(&launch(None)).await["error"]["code"], "model_not_allowed");
    let mut responses_only = route("responses-only");
    responses_only.protocol = "openai_responses".into();
    state.config.write().unwrap().routes = vec![responses_only.clone(), route("claude-*")];
    assert_eq!(c.call(&launch(Some("responses-only"))).await["error"]["code"], "model_not_allowed");
    assert_eq!(c.call(&launch(Some("kimi-k3"))).await["error"]["code"], "model_not_allowed");
    // server MVP seed 的形状：通配路由固定上游模型，默认别名取它
    let mut wild = route("*");
    wild.upstream_model = Some("Qwen3.8-27B".into());
    state.config.write().unwrap().routes = vec![responses_only, wild];
    let l = c.call(&launch(None)).await;
    assert_eq!((l["ok"].as_bool(), l["model"].as_str()), (Some(true), Some("Qwen3.8-27B")));
    assert_eq!(
        state
            .launch_tokens
            .read()
            .unwrap()
            .get(l["env"]["ANTHROPIC_API_KEY"].as_str().unwrap())
            .map(|binding| binding.session_id.as_str()),
        l["session_id"].as_str()
    );
    assert_eq!(l["env"]["ANTHROPIC_BASE_URL"], "http://127.0.0.1:1");
    assert!(l["env"].get("SECRET").is_none());
    let run_dir = dir.path().join("run").join(l["launch_id"].as_str().unwrap());
    assert!(run_dir.join("settings.json").exists());
    let sid = l["session_id"].as_str().unwrap().to_string();
    assert_eq!(state.active_session.read().unwrap().as_deref(), Some(sid.as_str()));
    let blocked_logout = c.call(r#"{"cmd":"logout"}"#).await;
    assert_eq!(blocked_logout["error"]["code"], "agents_running");
    assert_eq!(state.token.borrow().as_deref(), Some("dev_tok"));
    // Claude Code 写主会话文件，采集到 outbox
    let proj = dir.path().join("agents/claude-code/claude/projects/-tmp-x");
    std::fs::create_dir_all(&proj).unwrap();
    let line = json!({"type":"user","uuid":"u1","sessionId":sid,"message":{"role":"user","content":"你好"}});
    std::fs::write(proj.join(format!("{sid}.jsonl")), format!("{line}\n")).unwrap();
    let done = json!({"cmd":"launch_done","launch_id":l["launch_id"],"exit_code":0}).to_string();
    assert_eq!(c.call(&done).await, json!({"ok": true}));
    assert!(!run_dir.exists());
    assert!(state.active_session.read().unwrap().is_none());
    let kinds = timeout(T, async {
        loop {
            let k: Vec<String> = outbox
                .pending(0, 100)
                .unwrap()
                .into_iter()
                .filter(|r| r.item["session_id"] == sid)
                .map(|r| r.item["kind"].as_str().unwrap().to_string())
                .collect();
            if k.last().map(String::as_str) == Some("session_end") {
                return k;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(kinds, ["session_start", "user_message", "session_end"]);
    let bad = json!({"cmd":"launch","agent":"codex","program":program,"cwd":cwd,"env":{}}).to_string();
    assert_eq!(c.call(&bad).await["error"]["code"], "agent_not_allowed");

    let r = c.call("not json").await;
    assert_eq!((r["ok"].as_bool(), r["error"]["code"].as_str()), (Some(false), Some("invalid")));
    let r = c.call(r#"{"cmd":"rm -rf"}"#).await;
    assert_eq!(r["error"]["code"], "invalid");

    assert_eq!(c.call(r#"{"cmd":"shutdown"}"#).await, json!({"ok": true}));
    assert!(shutdown.is_cancelled());
    timeout(T, task).await.unwrap().unwrap();
    // Unix 关停时清理 socket 文件；Windows 具名管道没有对应文件，`transport::cleanup` 是空操作。
    #[cfg(unix)]
    assert!(!path.exists());
}

fn route(model: &str) -> onex_core::ws::Route {
    onex_core::ws::Route {
        model: model.into(),
        model_id: "mod_1".into(),
        provider_id: "prv_1".into(),
        protocol: "openai_chat".into(),
        base_url: "http://up/v1".into(),
        upstream_model: None,
        auth: onex_core::ws::UpstreamAuth::Bearer,
        proxy: None,
        maker_id: None,
        input_capabilities: None,
    }
}

#[tokio::test]
async fn cached_agent_launches_while_another_agent_downloads() {
    use onex_core::ws::AgentRelease;
    use sha2::{Digest, Sha256};
    use tokio::sync::Notify;

    const DOWNLOAD: &[u8] = b"fixture for the unrelated Codex download";
    const CACHED: &[u8] = b"fixture for the cached Claude Code executable";
    let waiting = Arc::new(Notify::new());
    let release_download = Arc::new(Notify::new());
    let app = axum::Router::new().route(
        "/v1/edge/agent-artifacts/rel_codex",
        axum::routing::get({
            let waiting = waiting.clone();
            let release_download = release_download.clone();
            move || async move {
                waiting.notify_one();
                release_download.notified().await;
                axum::body::Bytes::from_static(DOWNLOAD)
            }
        }),
    );
    let http_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", http_listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(http_listener, app).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("onexd.sock");
    let listener = ipc::bind(&socket).await.unwrap();
    let state = Arc::new(State::default());
    let shutdown = CancellationToken::new();
    let daemon = Arc::new(Ipc {
        state: state.clone(),
        outbox: Arc::new(Outbox::open(&dir.path().join("outbox.sqlite")).unwrap()),
        router_addr: Some("127.0.0.1:1".into()),
        server_url: Some(origin),
        launch: Some(ipc::LaunchCtx::new(dir.path().into(), reqwest::Client::new())),
        credentials: None,
        identity_transition: Default::default(),
        shutdown: shutdown.clone(),
    });
    let service = tokio::spawn(ipc::serve(listener, socket.clone(), daemon));
    let mut client = Client::connect(&socket).await;
    assert_eq!(client.call(r#"{"cmd":"login","token":"fixture-device-token"}"#).await["ok"], true);

    let record = |agent: &str, id: &str, contents: &[u8]| AgentRelease {
        id: id.into(),
        agent: agent.into(),
        version: "1.0.0".into(),
        os: onex_core::ipc::os_name().into(),
        arch: onex_core::ipc::arch_name().into(),
        url: format!("/v1/edge/agent-artifacts/{id}"),
        sha256: format!("{:x}", Sha256::digest(contents)),
        size: contents.len() as u64,
    };
    let cached = record("claude-code", "rel_claude", CACHED);
    let filename = if cfg!(windows) { "claude-code.exe" } else { "claude-code" };
    let program = dir.path().join("agents").join("claude-code").join("releases").join(&cached.sha256).join(filename);
    std::fs::create_dir_all(program.parent().unwrap()).unwrap();
    std::fs::write(&program, CACHED).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    {
        let mut config = state.config.write().unwrap();
        config.agents = vec![record("codex", "rel_codex", DOWNLOAD), cached];
        config.agent_cache = true;
        config.routes = vec![route("fixture-model")];
    }
    let download = |agent: &str| json!({"cmd":"download","agent":agent}).to_string();
    let launch = |agent: &str| json!({"cmd":"launch","agent":agent,"cwd":dir.path(),"env":{}}).to_string();
    let status_for = |reply: &Value, agent: &str| {
        reply["managed_agents"].as_array().unwrap().iter().find(|row| row["id"] == agent).unwrap()["status"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    assert_eq!(client.call(&download("codex")).await["ok"], true);
    timeout(T, waiting.notified()).await.unwrap();
    let processing = client.call(r#"{"cmd":"status"}"#).await;
    assert_eq!(status_for(&processing, "codex"), "downloading");
    assert_eq!(status_for(&processing, "claude-code"), "cached");
    for agent in ["codex", "claude-code"] {
        assert_eq!(client.call(&download(agent)).await["error"]["code"], "agent_preparation_busy");
    }
    assert_eq!(client.call(&launch("codex")).await["error"]["code"], "agent_preparation_busy");

    // The download response is still gated. The unrelated launch can use its exact cached release.
    let running = client.call(&launch("claude-code")).await;
    assert_eq!(running["ok"], true, "{running}");
    assert_eq!(running["program"], dir.path().join("agents/claude-code/installed").join(filename).to_string_lossy().as_ref());
    let status = client.call(r#"{"cmd":"status"}"#).await;
    assert_eq!(status_for(&status, "codex"), "downloading");
    assert_eq!(status_for(&status, "claude-code"), "running");
    let done = json!({"cmd":"launch_done","launch_id":running["launch_id"],"exit_code":0}).to_string();
    assert_eq!(client.call(&done).await["ok"], true);
    let upgrade = r#"{"cmd":"shutdown_when_idle"}"#;
    assert_eq!(client.call(upgrade).await["error"]["code"], "agents_running");
    release_download.notify_one();
    timeout(T, async {
        loop {
            if status_for(&client.call(r#"{"cmd":"status"}"#).await, "codex") == "cached" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(client.call(upgrade).await["ok"], true);
    assert!(shutdown.is_cancelled());
    timeout(T, service).await.unwrap().unwrap();
    server.abort();
}

/// Windows 具名管道没有"残留 socket 文件"的概念（管道没有文件系统残留，进程退出后管道名
/// 自动失效），这个用例只在 Unix 上有意义。
#[cfg(unix)]
#[tokio::test]
async fn stale_socket_file_is_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("onexd.sock");
    drop(std::os::unix::net::UnixListener::bind(&path).unwrap());
    assert!(path.exists());
    ipc::bind(&path).await.unwrap();
}

async fn start(
    dir: &std::path::Path,
    store: Option<Arc<dyn CredentialStore>>,
) -> (Arc<State>, Client, CancellationToken) {
    let path = dir.join("onexd.sock");
    let state = Arc::new(State::default());
    let outbox = Arc::new(Outbox::open(&dir.join("o.sqlite")).unwrap());
    let shutdown = CancellationToken::new();
    let listener = ipc::bind(&path).await.unwrap();
    let srv = Arc::new(Ipc {
        state: state.clone(),
        outbox,
        router_addr: Some("127.0.0.1:1".into()),
        server_url: Some("http://srv.example".into()),
        launch: Some(ipc::LaunchCtx::new(dir.to_path_buf(), reqwest::Client::new())),
        credentials: store,
        identity_transition: Default::default(),
        shutdown: shutdown.clone(),
    });
    tokio::spawn(ipc::serve(listener, path.clone(), srv));
    (state, Client::connect(&path).await, shutdown)
}

#[tokio::test]
async fn status_reports_cave_actions_from_the_selected_issuance_and_host() {
    use onex_core::ws::{AgentRelease, ToolRelease};

    let dir = tempfile::tempdir().unwrap();
    let (state, mut client, _shutdown) = start(dir.path(), None).await;
    let hosts = [("claude-code", "2.1.116"), ("codex", "0.164.0"), ("kimi-code", "2.3.0")];
    let qualified: Vec<Value> = serde_json::from_str(include_str!("../../../server/src/lntn/host-qualifications.json")).unwrap();
    let os = onex_core::ipc::os_name();
    let arch = onex_core::ipc::arch_name();
    let tool: ToolRelease = serde_json::from_value(json!({
        "id": "tool_01H00000000000000000000001", "name": "onex-dongtian", "version": "1.0.0",
        "kind": "skill", "agents": ["codex", "claude-code", "kimi-code"], "args": [],
        "sha256": "8651153d70d8d3c1f0e94c50abc2b08f0245c9da8079ca2ff5c5ee45293e7072",
        "size": 1024, "delivery": "selected"
    })).unwrap();
    {
        let mut cfg = state.config.write().unwrap();
        cfg.agent_cache = true;
        cfg.tools.push(tool.clone());
        cfg.agents = hosts.iter().map(|&(agent, version)| AgentRelease {
            id: agent.into(), agent: agent.into(), version: version.into(), os: os.into(), arch: arch.into(),
            url: format!("/v1/edge/agent-artifacts/{agent}"),
            sha256: qualified.iter().find(|row| row["agent"] == agent).unwrap()["sha256"].as_str().unwrap().into(),
            size: 1024,
        }).collect();
    }
    let status_cmd = r#"{"cmd":"status"}"#;
    let caps = |status: &Value, host: &str| {
        let row = status["managed_agents"].as_array().unwrap().iter().find(|row| row["id"] == host).unwrap();
        row.get("cave_capabilities").cloned()
    };
    let hidden = |status: &Value| hosts.iter().all(|(agent, _)| caps(status, agent).is_none());
    assert!(hidden(&client.call(status_cmd).await));
    assert_eq!(client.call(r#"{"cmd":"login","token":"test-device"}"#).await["ok"], true);
    let status = client.call(status_cmd).await;
    let mut expected = json!({"read_rules":"configured", "call_tools":"unavailable", "inspect_draft":"unavailable", "start_task":"unavailable",
        "resume_session":"unavailable", "append_session":"unavailable"});
    assert_eq!(caps(&status, "claude-code"), Some(expected.clone()));
    assert!(caps(&status, "kimi-code").is_none()); // 1.0.0 did not qualify Kimi.
    if (os, arch) == ("darwin", "arm64") {
        expected["start_task"] = json!("supported");
    }
    assert_eq!(caps(&status, "codex"), Some(expected));
    {
        let mut cfg = state.config.write().unwrap();
        cfg.agents[1].version = "0.100.0".into();
        cfg.tools[0].version = "1.0.1".into();
        cfg.tools[0].agents = vec!["kimi-code".into(), "codex".into()];
    }
    let status = client.call(status_cmd).await;
    assert_eq!(caps(&status, "codex").unwrap()["start_task"], "unavailable");
    assert_eq!(caps(&status, "kimi-code").unwrap()["read_rules"], "configured");
    assert!(caps(&status, "claude-code").is_none());
    state.config.write().unwrap().policy_blocked = true;
    assert!(hidden(&client.call(status_cmd).await));
    {
        let mut cfg = state.config.write().unwrap();
        cfg.policy_blocked = false;
        cfg.tools[0].sha256 = "b".repeat(64);
    }
    assert!(hidden(&client.call(status_cmd).await)); // Matching names never establish identity.
    state.config.write().unwrap().tools = vec![ToolRelease { kind: "mcp".into(), ..tool.clone() }];
    assert!(hidden(&client.call(status_cmd).await));
    let mut progress: Value = serde_json::from_str(include_str!("../../../server/src/dongtian/progress-release.json")).unwrap();
    progress["id"] = json!(tool.id);
    progress["size"] = json!(1024);
    state.config.write().unwrap().tools = vec![serde_json::from_value(progress).unwrap()];
    let status = client.call(status_cmd).await;
    for (host, _) in hosts {
        let actions = caps(&status, host).unwrap();
        let qualified = (os, arch) == ("darwin", "arm64") && host != "codex"; // Codex was downgraded above.
        assert_eq!(actions["call_tools"], if qualified { "configured" } else { "unavailable" }, "{host}");
        assert_eq!(actions["resume_session"], "unavailable", "{host}");
        assert_eq!(actions["append_session"], "unavailable", "{host}");
    }
    state.config.write().unwrap().agents[0].sha256 = "a".repeat(64);
    let changed = caps(&client.call(status_cmd).await, "claude-code").unwrap();
    assert_eq!(changed["read_rules"], "configured");
    assert_eq!(changed["call_tools"], "unavailable");
    let mut draft: Value = serde_json::from_str(include_str!("../../../server/src/lntn/releases/1.1.0/release.json")).unwrap();
    draft["id"] = json!(tool.id);
    draft["size"] = json!(1024);
    {
        let mut cfg = state.config.write().unwrap();
        cfg.agents[1].version = "0.164.0".into();
        cfg.tools = vec![serde_json::from_value(draft).unwrap()];
    }
    let status = client.call(status_cmd).await;
    assert_eq!(caps(&status, "codex").unwrap()["inspect_draft"],
        if (os, arch) == ("darwin", "arm64") { "configured" } else { "unavailable" });
    assert_eq!(caps(&status, "kimi-code").unwrap()["inspect_draft"], "unavailable");
    state.config.write().unwrap().tools.clear();
    assert!(hidden(&client.call(status_cmd).await));
}

#[tokio::test]
async fn login_persists_identity_and_rejects_conflicting_device_until_restart() {
    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn CredentialStore> = Arc::new(FakeCredentials::default());
    let (state, mut c, _shutdown) = start(dir.path(), Some(store.clone())).await;

    // 正常登录：server + device_id 齐全，落 Keychain
    let body = json!({"cmd":"login","token":"dev_tok_1","server":"http://srv.example","device_id":"dev_1"}).to_string();
    let r = c.call(&body).await;
    assert_eq!(r, json!({"ok": true}));
    assert_eq!(state.token.borrow().as_deref(), Some("dev_tok_1"));
    assert_eq!(state.expected_device_id.read().unwrap().as_deref(), Some("dev_1"));
    let saved = store.load().unwrap().unwrap();
    assert_eq!(saved.device_id, "dev_1");
    assert_eq!(saved.device_token, "dev_tok_1");
    assert_eq!(saved.server, "http://srv.example");
    // 保存的是 daemon 内存里这把私钥，不是 IPC 输入的任何值（Login 请求根本不带私钥字段）
    assert_eq!(onexd::secret::DeviceKey::from_bytes(saved.device_key).public_b64(), state.device_key.public_b64());

    // 同一次运行里换一个不同的设备身份登录：拒绝，不覆盖已生效的身份
    let conflict =
        json!({"cmd":"login","token":"dev_tok_2","server":"http://srv.example","device_id":"dev_2"}).to_string();
    let r = c.call(&conflict).await;
    assert_eq!(r["error"]["code"], "conflict");
    assert_eq!(state.token.borrow().as_deref(), Some("dev_tok_1"));
    assert_eq!(store.load().unwrap().unwrap().device_id, "dev_1");

    assert_eq!(c.call(&body).await, json!({"ok": true}));
    let legacy = c.call(r#"{"cmd":"login","token":"legacy"}"#).await;
    assert_eq!(legacy["error"]["code"], "conflict");
    assert_eq!(state.token.borrow().as_deref(), Some("dev_tok_1"));
}

#[tokio::test]
async fn logout_clears_keychain_and_shuts_down() {
    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn CredentialStore> = Arc::new(FakeCredentials::default());
    let (state, mut c, shutdown) = start(dir.path(), Some(store.clone())).await;

    let body = json!({"cmd":"login","token":"t","server":"http://srv.example","device_id":"dev_1"}).to_string();
    assert_eq!(c.call(&body).await, json!({"ok": true}));
    assert!(store.load().unwrap().is_some());
    state.config.write().unwrap().routes = vec![route("*")];
    state.secrets.write().unwrap().insert("prv_1".into(), "sk".into());

    let r = c.call(r#"{"cmd":"logout"}"#).await;
    assert_eq!(r, json!({"ok": true}));
    assert!(store.load().unwrap().is_none(), "keychain entry must be cleared");
    assert!(state.secrets.read().unwrap().is_empty());
    assert_eq!(state.config.read().unwrap().routes.len(), 0);
    assert!(shutdown.is_cancelled());
}

#[tokio::test]
async fn a_terminal_surviving_daemon_restart_keeps_its_account_until_it_closes() {
    let dir = tempfile::tempdir().unwrap();
    let launch = onexd::id::new("lch");
    let run = dir.path().join("run").join(&launch);
    std::fs::create_dir_all(&run).unwrap();
    let lock = onex_core::run_lock::claim(&run).unwrap();
    onexd::launch::clean_stale(dir.path());
    assert!(run.is_dir());
    let (_, mut client, shutdown) = start(dir.path(), None).await;
    assert_eq!(client.call(r#"{"cmd":"logout"}"#).await["error"]["code"], "agents_running");
    assert!(!shutdown.is_cancelled());
    drop(lock);
    assert_eq!(client.call(&json!({"cmd":"launch_done","launch_id":launch}).to_string()).await, json!({"ok":true}));
    assert!(!run.exists());
    assert_eq!(client.call(r#"{"cmd":"logout"}"#).await, json!({"ok":true}));
}

#[tokio::test]
async fn logout_fails_without_clearing_state_when_keychain_delete_fails() {
    struct Failing;
    impl CredentialStore for Failing {
        fn load(&self) -> anyhow::Result<Option<DeviceCredentials>> {
            Ok(None)
        }
        fn save(&self, _: &DeviceCredentials) -> anyhow::Result<()> {
            Ok(())
        }
        fn clear(&self) -> anyhow::Result<()> {
            anyhow::bail!("keychain is locked")
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let (state, mut c, shutdown) = start(dir.path(), Some(Arc::new(Failing))).await;
    state.config.write().unwrap().routes = vec![route("*")];

    let r = c.call(r#"{"cmd":"logout"}"#).await;
    assert_eq!(r["error"]["code"], "internal");
    assert!(!shutdown.is_cancelled(), "daemon must not shut down when it cannot report a clean logout");
    // 失败时不假装已经清了状态
    assert_eq!(state.config.read().unwrap().routes.len(), 1);
}

#[tokio::test]
async fn launch_without_program_downloads_the_managed_release() {
    let body = b"#!/bin/sh\necho hi\n".to_vec();
    use sha2::{Digest, Sha256};
    let sha256 = {
        let mut h = Sha256::new();
        h.update(&body);
        h.finalize().iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    let app = axum::Router::new().route(
        "/claude",
        axum::routing::get({
            let body = body.clone();
            move || async move { body }
        }),
    );
    let next_body = b"#!/bin/sh\necho updated\n";
    let app = app.route("/next", axum::routing::get(move || async { next_body.as_slice() }));
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/claude", l.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let (state, mut c, _shutdown) = start(dir.path(), None).await;
    assert_eq!(c.call(r#"{"cmd":"login","token":"t"}"#).await, json!({"ok": true}));
    let mut wild = route("*");
    wild.upstream_model = Some("Qwen3.8-27B".into());
    let release = onex_core::ws::AgentRelease {
        id: "rel_1".into(),
        agent: "claude-code".into(),
        version: "2.1.311".into(),
        os: onex_core::ipc::os_name().into(),
        arch: onex_core::ipc::arch_name().into(),
        url,
        sha256,
        size: body.len() as u64,
    };
    *state.config.write().unwrap() = onexd::state::ConfigSnapshot {
        model_limits: Default::default(),
        tools: vec![],
        agent_cache: false,
        revision: 1,
        capability_contract: Some(onex_core::ws::CapabilityContract { platform_revision: 1, tenant_revision: 0 }),
        policy: None,
        policy_blocked: false,
        routes: vec![wild],
        rates: vec![],
        agents: vec![release],
    };

    let cwd = dir.path().to_string_lossy().to_string();
    let req =
        json!({"cmd":"launch","agent":"claude-code","program":null,"cwd":cwd,"env":{"PATH":"/usr/bin"}}).to_string();
    let l = c.call(&req).await;
    assert_eq!(l["ok"], true, "{l}");
    let program = l["program"].as_str().unwrap();
    let expected_cache = dir.path().join("agents").join("claude-code").join("installed");
    assert!(std::path::Path::new(program).starts_with(&expected_cache), "{program}");
    assert_eq!(std::fs::read(program).unwrap(), body);

    let second = c.call(&req).await;
    assert_eq!(second["ok"], true);
    assert_eq!(second["program"], l["program"]);
    let running = c.call(r#"{"cmd":"status"}"#).await;
    assert_eq!(running["managed_agents"][0]["instance_count"], 2);
    let first_token = l["env"]["ANTHROPIC_API_KEY"].as_str().unwrap();
    let second_token = second["env"]["ANTHROPIC_API_KEY"].as_str().unwrap();
    assert_ne!(first_token, second_token);
    assert_ne!(l["session_id"], second["session_id"]);
    let finish = json!({"cmd":"launch_done","launch_id":l["launch_id"],"exit_code":0}).to_string();
    assert_eq!(c.call(&finish).await["ok"], true);
    {
        let tokens = state.launch_tokens.read().unwrap();
        assert!(!tokens.contains_key(first_token));
        assert_eq!(tokens.get(second_token).map(|binding| binding.session_id.as_str()), second["session_id"].as_str());
    }
    let s = c.call(r#"{"cmd":"status"}"#).await;
    assert_eq!(
        s["managed_agents"],
        json!([{"id":"claude-code","version":"2.1.311","status":"running","instance_count":1}])
    );
    let finish = json!({"cmd":"launch_done","launch_id":second["launch_id"],"exit_code":0}).to_string();
    assert_eq!(c.call(&finish).await["ok"], true);
    let s = c.call(r#"{"cmd":"status"}"#).await;
    assert_eq!(
        s["managed_agents"],
        json!([{"id":"claude-code","version":"2.1.311","status":"cached","instance_count":0}])
    );
    assert_eq!(s["capability_contract"], json!({"platform_revision":1,"tenant_revision":0}));

    std::fs::remove_file(program).unwrap();
    assert_eq!(c.call(r#"{"cmd":"download","agent":"claude-code"}"#).await["ok"], true);
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let status = c.call(r#"{"cmd":"status"}"#).await;
            if status["managed_agents"][0]["status"] == "cached" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(std::fs::read(program).unwrap(), body);

    // A push offers the new build alongside the employee's current grant. A
    // normal launch still uses the installed version. Explicit Update switches.
    let previous = state.config.read().unwrap().agents[0].clone();
    let mut next = previous.clone();
    next.version = "2.1.312".into();
    next.id = "rel_next".into();
    next.sha256 = format!("{:x}", sha2::Sha256::digest(next_body));
    next.size = next_body.len() as u64;
    next.url = next.url.replace("/claude", "/next");
    state.config.write().unwrap().agents.push(next.clone());
    let status = c.call(r#"{"cmd":"status"}"#).await;
    assert_eq!(status["managed_agents"][0]["status"], "update_available");
    assert_eq!(status["managed_agents"][0]["installed_version"], previous.version.as_str());
    let retained = c.call(&req).await;
    assert_eq!(retained["ok"], true);
    assert_eq!(std::fs::read(program).unwrap(), body);
    let download = r#"{"cmd":"download","agent":"claude-code"}"#;
    assert_eq!(c.call(download).await["error"]["code"], "agents_running");
    assert_eq!(c.call(&json!({"cmd":"launch_done","launch_id":retained["launch_id"],"exit_code":0}).to_string()).await["ok"], true);

    // A revoked old version is never used just because its executable still exists.
    state.config.write().unwrap().agents = vec![next.clone()];
    assert_eq!(c.call(&req).await["error"]["code"], "update_required");
    state.config.write().unwrap().agents[0].url = previous.url.clone();
    assert_eq!(c.call(download).await["ok"], true);
    timeout(T, async {
        while c.call(r#"{"cmd":"status"}"#).await["managed_agents"][0]["status"] != "download_failed" {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    assert_eq!(std::fs::read(program).unwrap(), body);
    state.config.write().unwrap().agents[0] = next;
    // rc64 left old verified archives in per-digest directories. Remove only
    // known package bytes, keeping unrelated files, profiles and workspaces.
    let root = expected_cache.parent().unwrap();
    let legacy = root.join("releases").join(&previous.sha256);
    std::fs::create_dir_all(&legacy).unwrap();
    let legacy_program = legacy.join(std::path::Path::new(program).file_name().unwrap());
    std::fs::write(&legacy_program, &body).unwrap();
    std::fs::write(legacy.join("user-note.txt"), b"keep").unwrap();
    assert_eq!(c.call(download).await["ok"], true);
    timeout(T, async {
        while c.call(r#"{"cmd":"status"}"#).await["managed_agents"][0]["status"] != "cached" {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    assert_eq!(std::fs::read(program).unwrap(), next_body);
    assert!(!legacy_program.exists());
    assert_eq!(std::fs::read(legacy.join("user-note.txt")).unwrap(), b"keep");
    let updated = c.call(&req).await;
    assert_eq!(updated["program"], l["program"]);
    assert_eq!(c.call(&json!({"cmd":"launch_done","launch_id":updated["launch_id"],"exit_code":0}).to_string()).await["ok"], true);

    state.config.write().unwrap().agents.clear();
    assert_eq!(c.call(&req).await["error"]["code"], "agent_not_allowed");
    let legacy = json!({"cmd":"launch","agent":"claude-code","program":program,"cwd":cwd,"env":{"PATH":"/usr/bin"}});
    assert_eq!(c.call(&legacy.to_string()).await["error"]["code"], "agent_not_allowed");
    let s = c.call(r#"{"cmd":"status"}"#).await;
    assert_eq!(s["managed_agents"], json!([]));
    assert!(std::path::Path::new(program).exists());
}

/// v0.13：处于 cutoff 且没有租约时，`onex run` 启动 Agent 立即申请一次租约，不等下一个周期。
#[tokio::test]
async fn launch_requests_a_lease_immediately_when_cut_off_without_one() {
    let dir = tempfile::tempdir().unwrap();
    let (state, mut c, _shutdown) = start(dir.path(), None).await;
    assert_eq!(c.call(r#"{"cmd":"login","token":"t"}"#).await, json!({"ok": true}));
    let mut wild = route("*");
    wild.upstream_model = Some("Qwen3.8-27B".into());
    state.config.write().unwrap().routes = vec![wild];

    // 模拟 Server 续租回 cutoff 且结清：没有租约，处于 cutoff
    state
        .lease
        .grant(&onex_core::ws::Lease {
            model_budgets: Default::default(),
            commerce_plan_id: None,
            id: "m1".into(),
            re: None,
            lease_id: "lse_1".into(),
            expires_at: onexd::pricing::format_ms(onexd::outbox::now_ms() + 600_000),
            budget_milli: 100,
            seq: 1,
        })
        .unwrap();
    state.lease.cutoff("balance", Some("lse_1")).unwrap();
    assert!(state.lease.lease_id().is_none());
    assert!(state.lease.take_lease_request().is_some(), "cutoff 本身已经排好了第一次申请");
    // 消费掉它，模拟已经发过；不该再有排队的，直到下一个 60 秒窗口
    assert!(state.lease.take_lease_request().is_none());

    #[cfg(unix)]
    let (program, path_env) = ("/bin/echo", "/usr/bin");
    #[cfg(windows)]
    let (program, path_env) = (r"C:\Windows\System32\cmd.exe", r"C:\Windows\System32");
    let cwd = dir.path().to_string_lossy().to_string();
    let req = json!({"cmd":"launch","agent":"claude-code","program":program,"cwd":cwd,
        "env":{"PATH":path_env},"model":null})
    .to_string();
    let l = c.call(&req).await;
    assert_eq!(l["ok"], true, "{l}");
    // 启动触发了一次立即申请，不受上一次窗口限制
    assert!(state.lease.take_lease_request().is_some());
}

#[tokio::test]
async fn launch_without_program_and_no_matching_release_fails() {
    let dir = tempfile::tempdir().unwrap();
    let (_state, mut c, _shutdown) = start(dir.path(), None).await;
    assert_eq!(c.call(r#"{"cmd":"login","token":"t"}"#).await, json!({"ok": true}));
    let cwd = dir.path().to_string_lossy().to_string();
    let req =
        json!({"cmd":"launch","agent":"claude-code","program":null,"cwd":cwd,"env":{"PATH":"/usr/bin"}}).to_string();
    let r = c.call(&req).await;
    // 没有匹配 agent/os/arch 的发行记录：在选型下载这一步就失败，不等到校验模型
    assert_eq!(r["error"]["code"], "agent_not_allowed", "{r}");
    assert!(r["error"]["message"].as_str().unwrap().contains("没有可用的受管发行版本"), "{r}");
}
