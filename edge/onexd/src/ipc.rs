//! 本机 IPC：按行分隔的 JSON 协议，Unix 走 socket、Windows 走具名管道，见 `onex_core::transport`
//! 和 `onex_core::ipc`。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::Result;
use onex_core::ipc::{ArtifactProgress, ErrorBody, ManagedAgent, Request, Status};
use onex_core::transport::{self, Connection, Listener};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

use crate::credentials::{CredentialStore, DeviceCredentials, HistoryIdentity, HistoryScope};
use crate::desktop_launch::DeepSeekModel;
use crate::outbox::Outbox;
use crate::pricing::format_ms;
use crate::router::AgentProtocol;
use crate::state::State;

/// 一行请求的长度上限，防止本机其他进程塞大包。
const MAX_LINE: u64 = 64 * 1024;

/// `crate::launch::prepare` 已经实现准备逻辑的 agent。和 `managed_runtime::SUPPORTED_AGENTS`
/// 不是同一个名单：后者是「Server 下发的发行记录认哪些 agent 名字」，这里是「onexd 本机真的会
/// 准备启动」，两者独立演进（例如先接入制品下发，后接入启动准备）。S1 只有 Claude Code；
/// S2 接入 Codex、Kimi Code 时在这里加名字，并给 `launch.rs` 加对应的 `prepare_<agent>`。
const LAUNCHABLE_AGENTS: &[&str] =
    &["claude-code", "codex", "kimi-code", "deepseek-desktop", "workbuddy", "claude-desktop", "codex-desktop"];

pub struct Ipc {
    pub state: Arc<State>,
    pub outbox: Arc<Outbox>,
    pub router_addr: Option<String>,
    /// Server 的 HTTP 根地址，从 WS 地址推出
    pub server_url: Option<String>,
    /// 受管启动需要的 daemon 数据目录和本机令牌；None 时不支持 launch
    pub launch: Option<LaunchCtx>,
    /// 设备身份持久化；None 时（非 macOS 或测试未配置）Login 只存内存，和此前行为一致
    pub credentials: Option<Arc<dyn CredentialStore>>,
    pub identity_transition: tokio::sync::Mutex<()>,
    pub shutdown: CancellationToken,
}

pub struct LaunchCtx {
    pub home: PathBuf,
    /// 下载受管制品用；和上游 router 的客户端分开，走正常代理设置（CDN 在公网）
    pub http: reqwest::Client,
    /// launch_id → 进行中的启动
    running: Arc<std::sync::Mutex<std::collections::HashMap<String, Running>>>,
    preparing: Arc<std::sync::Mutex<PreparationSlots>>,
    download_failed: std::sync::Mutex<HashMap<String, String>>,
    desktop_tasks: std::sync::Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

struct Running {
    agent: String,
    stop: CancellationToken,
    code: Arc<std::sync::Mutex<Option<i32>>>,
    capture: Option<tokio::task::JoinHandle<()>>,
    session_id: String,
    token: String,
    search: Option<SearchAccess>,
    progress: Option<crate::hosted_search::McpConfig>,
}

struct SearchAccess {
    capability: String,
    releases: Vec<String>,
    sessions: HashMap<String, String>,
}

#[derive(Clone)]
struct Preparation {
    agent: String,
    release_id: Option<String>,
    progress: Option<ArtifactProgress>,
}

#[derive(Clone, Copy)]
enum PreparationKind {
    Download,
    Launch,
}

#[derive(Clone, Default)]
struct PreparationSlots {
    download: Option<Preparation>,
    launch: Option<Preparation>,
    stopping: bool,
}

impl PreparationSlots {
    fn slot(&mut self, kind: PreparationKind) -> &mut Option<Preparation> {
        match kind {
            PreparationKind::Download => &mut self.download,
            PreparationKind::Launch => &mut self.launch,
        }
    }

    fn for_agent(&self, agent: &str) -> Option<&Preparation> {
        [self.download.as_ref(), self.launch.as_ref()].into_iter().flatten().find(|entry| entry.agent == agent)
    }
}

struct Preparing {
    slots: Arc<std::sync::Mutex<PreparationSlots>>,
    kind: PreparationKind,
}

impl Preparing {
    fn bind_release(&self, release: &str) {
        if let Some(preparation) = self.slots.lock().unwrap().slot(self.kind) {
            preparation.release_id = Some(release.to_owned());
        }
    }

    fn progress(&self, update: ArtifactProgress) {
        if let Some(preparation) = self.slots.lock().unwrap().slot(self.kind) {
            preparation.progress = Some(update);
        }
    }
}

impl Drop for Preparing {
    fn drop(&mut self) {
        *self.slots.lock().unwrap().slot(self.kind) = None;
    }
}

impl LaunchCtx {
    pub fn new(home: PathBuf, http: reqwest::Client) -> Self {
        Self {
            home,
            http,
            running: Default::default(),
            preparing: Default::default(),
            download_failed: Default::default(),
            desktop_tasks: Default::default(),
        }
    }

    fn try_prepare(&self, kind: PreparationKind, agent: &str) -> Option<Preparing> {
        let mut preparing = self.preparing.lock().unwrap();
        if preparing.stopping || preparing.for_agent(agent).is_some() || preparing.slot(kind).is_some() {
            return None;
        }
        *preparing.slot(kind) = Some(Preparation { agent: agent.to_owned(), release_id: None, progress: None });
        Some(Preparing { slots: self.preparing.clone(), kind })
    }

    fn has_previous_cli(&self) -> bool {
        let Ok(entries) = std::fs::read_dir(self.home.join("run")) else { return false };
        let current = self.running.lock().unwrap();
        entries.flatten().any(|entry| {
            entry.file_name().to_str().is_some_and(|id| {
                crate::launch::is_generated_launch_id(id)
                    && !current.contains_key(id)
                    && onex_core::run_lock::is_active(&entry.path())
            })
        })
    }

    fn can_replace_agent(&self, release: &onex_core::ws::AgentRelease) -> bool {
        let root = self.home.join("agents").join(&release.agent);
        if crate::agent_install::matches(&root.join("installed"), release) {
            return true;
        }
        if self.running.lock().unwrap().values().any(|run| run.agent == release.agent) || self.has_previous_cli() {
            return false;
        }
        #[cfg(target_os = "macos")]
        if root.exists() && !matches!(onex_core::daemon::macos_agent_processes_alive(&root), Ok(false)) {
            return false;
        }
        true
    }

    fn has_open_agents(&self) -> bool {
        if !self.running.lock().unwrap().is_empty() {
            return true;
        }
        self.has_previous_cli()
    }

    fn stop_preparations_when_idle(&self) -> bool {
        let mut preparing = self.preparing.lock().unwrap();
        if preparing.download.is_some()
            || preparing.launch.is_some()
            || self.has_open_agents()
            || self.desktop_tasks.lock().unwrap().iter().any(|task| !task.is_finished())
        {
            return false;
        }
        #[cfg(target_os = "macos")]
        if let Some(devices) = self.home.parent().filter(|path| path.ends_with("devices")) {
            match onex_core::daemon::macos_managed_processes_alive(devices) {
                Ok(false) => {}
                Ok(true) => return false,
                Err(error) => {
                    warn!(%error, "cannot verify that macOS managed agents have exited");
                    return false;
                }
            }
        }
        preparing.stopping = true;
        true
    }
}

/// 绑定本机 IPC 入口（Unix socket 或 Windows 具名管道，权限收紧到当前用户，拒绝远程）。
/// 已有入口能连上说明另一个 onexd 在跑，报错退出；Unix 下连不上是残留文件，删掉重建。
pub async fn bind(path: &std::path::Path) -> Result<Listener> {
    transport::bind(path).await
}

pub async fn serve(listener: Listener, path: PathBuf, ipc: Arc<Ipc>) {
    loop {
        tokio::select! {
            _ = ipc.shutdown.cancelled() => break,
            r = listener.accept() => match r {
                Ok(conn) => {
                    let ipc = ipc.clone();
                    let socket = path.clone();
                    tokio::spawn(async move {
                        if let Err(e) = handle(conn, &ipc, &socket).await {
                            warn!(error = %format!("{e:#}"), "ipc connection");
                        }
                    });
                }
                Err(e) => warn!(error = %e, "ipc accept"),
            }
        }
    }
    if let Some(ctx) = &ipc.launch {
        let mut tasks = std::mem::take(&mut *ctx.desktop_tasks.lock().unwrap());
        for launch in ctx.running.lock().unwrap().values_mut() {
            if let Some(capture) = launch.capture.take() {
                launch.stop.cancel();
                tasks.push(capture);
            }
        }
        let joining = async {
            for task in tasks {
                let _ = task.await;
            }
        };
        if tokio::time::timeout(std::time::Duration::from_secs(5), joining).await.is_err() {
            warn!("agent shutdown did not finish; outstanding sessions will recover after restart");
        }
    }
    transport::cleanup(&path);
}

async fn handle(stream: Connection, ipc: &Arc<Ipc>, socket: &Path) -> Result<()> {
    let (r, mut w) = stream.into_split();
    let mut r = BufReader::new(r);
    let mut line = Vec::new();
    loop {
        line.clear();
        let mut n = (&mut r).take(MAX_LINE).read_until(b'\n', &mut line).await?;
        let limit = if line.starts_with(br#"{"cmd":"issue_submit","#) {
            4_400_000
        } else if line.starts_with(br#"{"cmd":"lntn_directory_snapshot","#) {
            256 * 1024
        } else { MAX_LINE };
        if n as u64 == MAX_LINE && !line.ends_with(&[b'\n']) && limit > MAX_LINE {
            n += (&mut r).take(limit - MAX_LINE).read_until(b'\n', &mut line).await?;
        }
        if n == 0 {
            return Ok(());
        }
        if !line.ends_with(&[b'\n']) && n as u64 == limit {
            write_line(&mut w, &err("invalid", "请求超过大小限制")).await?;
            return Ok(());
        }
        let request = serde_json::from_slice::<Request>(&line);
        let _identity = if matches!(
            request,
            Ok(Request::Login { .. }
                | Request::ResumeDevice { .. }
                | Request::Logout
                | Request::LogoutDevice { .. }
                | Request::ShutdownWhenIdle { .. }
                | Request::Shutdown)
        ) {
            Some(ipc.identity_transition.lock().await)
        } else {
            None
        };
        if ipc.shutdown.is_cancelled() {
            return Ok(());
        }
        let (reply, stop) = match request {
            Ok(req) => dispatch(req, ipc, socket).await,
            Err(e) => (err("invalid", &format!("无法解析请求：{e}")), false),
        };
        // 先决定好的关停不能因为回复写失败（调用方已经断开）就不生效。
        let written = write_line(&mut w, &reply).await;
        if stop {
            ipc.shutdown.cancel();
            return written;
        }
        written?;
    }
}

async fn dispatch(req: Request, ipc: &Arc<Ipc>, socket: &Path) -> (Value, bool) {
    match req {
        Request::Status => (ok(status(ipc)), false),
        Request::InstanceQuery { command_id, generation } => {
            let result = match ipc.outbox.query_instance(&command_id, generation) {
                Ok(status) => json!({"status": status}),
                Err(error) => {
                    warn!(%error, "could not read instance binding");
                    err("internal", "无法读取实例状态")
                }
            };
            (result, false)
        },
        Request::LntnGngnStart { device_id, cwd, parent, scope } => (crate::gngn::start(ipc, &device_id, &cwd, parent, scope).await, false),
        Request::LntnDraft { device_id, operation } => (crate::lntn_draft::execute(ipc, &device_id, operation).await, false),
        Request::LntnDirectorySnapshot { device_id, snapshot } =>
            (directory_snapshot(ipc,&device_id,snapshot).await,false),
        Request::IssueSubmit { device_id, text, images, logs } => {
            let body = json!({"text": text, "images": images, "logs": logs});
            (issue_request(ipc, &device_id, IssueRequest::Submit(body)).await, false)
        }
        Request::IssueList { device_id, cursor } =>
            (issue_request(ipc, &device_id, IssueRequest::List(cursor)).await, false),
        Request::IssueDetail { device_id, id, before_revision } =>
            (issue_request(ipc, &device_id, IssueRequest::Detail { id, before_revision }).await, false),
        Request::IssueComment { device_id, id, text, revision, request_id } => {
            let body = json!({"text": text, "revision": revision});
            (issue_request(ipc, &device_id, IssueRequest::Comment { id, body, request_id }).await, false)
        }
        Request::Login { token, server, device_id } => (login(ipc, token, server, device_id), false),
        Request::ResumeDevice { server, session_token } => resume_device(ipc, &server, &session_token).await,
        Request::Logout => logout(ipc),
        Request::LogoutDevice { device_id } => {
            if ipc.state.expected_device_id.read().unwrap().as_ref() != Some(&device_id) {
                (err("conflict", "本机当前登录设备已变化"), false)
            } else {
                logout(ipc)
            }
        }
        // 只给公钥，私钥不出 daemon
        Request::DeviceInfo => {
            (json!({"ok": true, "public_key": ipc.state.device_key.public_b64(), "server_url": ipc.server_url}), false)
        }
        Request::Launch { agent, program, cwd, env, model, agent_version } => (
            launch(ipc, socket, &agent, program.as_deref(), &cwd, &env, model.as_deref(), agent_version.as_deref(), None)
                .await,
            false,
        ),
        Request::LaunchDelegatedCodex { ref delegation_id, pinned_cwd: false, .. } if delegation_id.starts_with("sdg_") =>
            (err("invalid","本人委派需要能核验目录身份的新版 CLI"), false),
        Request::LaunchDelegatedCodex { delegation_id, cwd, env, model, private_stdin, .. } => (
            launch(ipc, socket, "codex", None, &cwd, &env, model.as_deref(), None, Some((&delegation_id, private_stdin))).await,
            false,
        ),
        Request::Download { agent } => (start_download(ipc, &agent), false),
        Request::HostedSearch { launch_id, capability, release_id, query, limit, call_key } => {
            (hosted_search(ipc, &launch_id, &capability, &release_id, &query, limit, &call_key).await, false)
        }
        Request::CaveProgress { launch_id, capability, release_id, cave_id } => {
            (cave_tool(ipc,&launch_id,&capability,&release_id,&cave_id,None).await, false)
        }
        Request::LntnDraftInspect { launch_id, capability, release_id, cave_id, draft_id } => {
            (cave_tool(ipc,&launch_id,&capability,&release_id,&cave_id,Some(&draft_id)).await, false)
        }
        Request::WorkItemTool { launch_id, capability, release_id, action, input } => {
            (work_tool(ipc,&launch_id,&capability,&release_id,action,&input).await, false)
        }
        Request::SessionTool { launch_id, capability, release_id, action, input } => {
            (session_tool(ipc,&launch_id,&capability,&release_id,action,&input).await, false)
        }
        Request::LaunchDone { launch_id, exit_code } => {
            let _identity = ipc.identity_transition.lock().await;
            let Some(ctx) = &ipc.launch else { return (err("invalid", "这个 onexd 不支持启动 Agent"), false) };
            let launch = {
                let mut running = ctx.running.lock().unwrap();
                let Some(launch) = running.get(&launch_id) else {
                    // A terminal from before a daemon restart can still close normally.
                    if crate::launch::is_generated_launch_id(&launch_id)
                        && !onex_core::run_lock::is_active(&ctx.home.join("run").join(&launch_id))
                    {
                        let _ = crate::launch::finish(&ctx.home, &launch_id);
                    }
                    return (json!({"ok": true}), false);
                };
                if crate::state::is_desktop_agent(&launch.agent) {
                    // The desktop supervisor drains the original journal before closing.
                    launch.stop.cancel();
                    return (json!({"ok": true}), false);
                }
                running.remove(&launch_id).unwrap()
            };
            info!(%launch_id, ?exit_code, "agent exited");
            let delegation = ipc.state.launch_tokens.write().unwrap().remove(&launch.token).and_then(|b| b.delegation);
            ipc.state.claude_history.write().unwrap().remove(&launch.token);
            ipc.state.codex_history.write().unwrap().remove(&launch.token);
            ipc.state.kimi_history.write().unwrap().remove(&launch.token);
            ipc.state.desktop_sessions.stop(&launch.token);
            ipc.state.workbuddy_turns.stop(&launch.token);
            *launch.code.lock().unwrap() = exit_code;
            launch.stop.cancel();
            if let Some(capture) = launch.capture
                && let Err(error) = capture.await
            {
                warn!(%launch_id, %error, "final native transcript capture stopped");
            }
            ipc.state.active_session.write().unwrap().take_if(|s| *s == launch.session_id);
            if let Err(error) = crate::launch::finish(&ctx.home, &launch_id) {
                return (err("invalid", &format!("{error:#}")), false);
            }
            if exit_code == Some(0) && let Some(binding) = delegation {
                let token = ipc.state.token.borrow().clone().unwrap_or_default();
                if let Err(msg) = binding.complete_output() { return (err("delegation_result", msg), false); }
                return match binding.send_pending(&token).await {
                    Ok(true) => (json!({"ok":true, "delegation_result":true}), false),
                    Ok(false) => (err("delegation_result", "终答未找到"), false),
                    Err(msg) => (err("delegation_result", &format!("{msg}。终答已保留，可用原委派命令重试回传。")), false),
                };
            }
            (json!({"ok":true}), false)
        }
        Request::ShutdownWhenIdle { expected_pid } => {
            if expected_pid.is_some_and(|pid| pid != std::process::id()) {
                return (err("conflict", "后台进程已改变"), false);
            }
            if ipc.state.upstream.lock().unwrap().inflight != 0
                || ipc.state.lease.has_active_requests()
                || !ipc.launch.as_ref().is_none_or(LaunchCtx::stop_preparations_when_idle)
            {
                return (err("agents_running", "等待受管 Agent、下载及请求结束后再更新后台服务"), false);
            }
            info!("idle upgrade shutdown requested via ipc");
            (json!({"ok": true}), true)
        }
        Request::Shutdown => {
            info!("shutdown requested via ipc");
            (json!({"ok": true}), true)
        }
    }
}

enum IssueRequest {
    List(Option<String>),
    Submit(Value),
    Detail { id: String, before_revision: Option<u64> },
    Comment { id: String, body: Value, request_id: String },
}

/// Publishing is explicit and infrequent. Verify the actual executable bytes,
/// using the same installed-version selection as launch, without fetching anything.
async fn published_codex(ipc: &Ipc) -> Option<onex_core::ws::AgentRelease> {
    let ctx = ipc.launch.as_ref()?;
    let release = {
        let pool = ipc.state.pool_launch_config();
        let config = ipc.state.config.read().unwrap();
        let config = pool.as_ref().unwrap_or(&config);
        if config.policy_blocked || !config.policy.as_ref().is_some_and(|p| p.summary.lntn_granted == Some(true)) { return None; }
        let target = crate::managed_runtime::select(&config.agents,"codex",onex_core::ipc::os_name(),onex_core::ipc::arch_name()).ok()?;
        let release = if crate::agent_install::pending(&ctx.home.join("agents/codex"),target) {
            crate::managed_runtime::installed_authorized(&ctx.home,&config.agents,target)?
        } else { target };
        if !crate::cave_capabilities::qualification(release).is_some_and(|host|host.delegation)
            || (config.agent_cache && !crate::managed_runtime::is_server_artifact(release)) { return None; }
        release.clone()
    };
    let path = crate::managed_runtime::cache_path(&ctx.home,"codex",&release);
    tokio::task::spawn_blocking(move || {
        crate::managed_runtime::verify(&path,release.size,&release.sha256).ok()?;
        Some(release)
    }).await.ok().flatten()
}

async fn directory_snapshot(ipc: &Ipc, device: &str, snapshot: Option<onex_core::ipc::DirectorySnapshot>) -> Value {
    let _identity = ipc.identity_transition.lock().await;
    let current = ipc.state.expected_device_id.read().unwrap().clone()
        .or_else(|| ipc.state.conn.lock().unwrap().device_id.clone());
    if current.as_deref() != Some(device) {
        return err("conflict", "本机登录设备已变化");
    }
    let Some(token) = ipc.state.token.borrow().clone() else { return err("unauthenticated", "设备未登录") };
    let Some(origin) = ipc.server_url.as_deref().and_then(normalize_origin) else { return err("invalid","服务地址无效") };
    let Ok(client) = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(10)).build() else { return err("internal","连接初始化失败") };
    let url = format!("{origin}/v1/edge/lntn/directories");
    let send = |request: reqwest::RequestBuilder| request.bearer_auth(&token).header("X-OneX-Device-Id",device).send();
    let response = match snapshot {
        Some(body) => {
            if !onex_core::lntn::is_initialized() { return err("forbidden", "请先初始化本机灵通"); }
            let mut payload = json!(body);
            if let Some(release) = published_codex(ipc).await {
                payload["codex_release"] = json!({"id":release.id,"version":release.version,"sha256":release.sha256});
            }
            match send(client.post(&url).json(&payload)).await {
                Ok(reply) if reply.status() == reqwest::StatusCode::UNPROCESSABLE_ENTITY => {
                    let error = reply.json::<Value>().await.unwrap_or_default();
                    let legacy = error.pointer("/error/detail/fields").and_then(Value::as_array).is_some_and(|fields|
                        !fields.is_empty() && fields.iter().all(|f| matches!(f.as_str(), Some("body.codex_release" | "body.root_hashes"))));
                    if !legacy { return err("invalid","服务端拒绝了目录快照字段"); }
                    // Previous Servers can still publish this selection for browsing.
                    let names = json!({"root_name":body.root_name,"names":body.names,"captured_at_ms":body.captured_at_ms});
                    send(client.post(&url).json(&names)).await
                }
                reply => reply,
            }
        }
        None => send(client.delete(url)).await,
    };
    let Ok(response) = response else { return err("unavailable","无法连接服务端") };
    if !response.status().is_success() {
        let status = response.status().as_u16();
        return err(match status {401=>"unauthenticated",403=>"forbidden",409=>"conflict",422=>"invalid",_=>"unavailable"},
            &format!("目录快照请求未完成（HTTP {status}）"));
    }
    match response.json::<Value>().await {
        Ok(receipt) => json!({"ok":true,"snapshot":receipt}),
        Err(_) => err("unavailable","目录快照回执格式错误"),
    }
}

async fn issue_request(ipc: &Ipc, device: &str, route: IssueRequest) -> Value {
    let (operation, writes) = match &route {
        IssueRequest::List(_) => ("list", false),
        IssueRequest::Submit(_) => ("submit", true),
        IssueRequest::Detail { .. } => ("detail", false),
        IssueRequest::Comment { .. } => ("comment", true),
    };
    if let IssueRequest::Detail { id, .. } | IssueRequest::Comment { id, .. } = &route {
        if !id.strip_prefix("iss_").is_some_and(|suffix| {
            !suffix.is_empty() && suffix.len() <= 60 && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
        }) {
            return issue_failure(operation, "invalid", "issue_input_invalid", "validate", None);
        }
    }
    let mut identity = Some(ipc.identity_transition.lock().await);
    if ipc.state.expected_device_id.read().unwrap().as_deref() != Some(device) {
        return issue_failure(operation, "conflict", "issue_identity_changed", "identity", None);
    }
    let Some(token) = ipc.state.token.borrow().clone() else {
        return issue_failure(operation, "unauthenticated", "issue_identity_missing", "identity", None);
    };
    let Some(origin) = ipc.server_url.as_deref().and_then(normalize_origin) else {
        return issue_failure(operation, "invalid", "issue_origin_invalid", "origin", None);
    };
    if !writes {
        drop(identity.take());
    }
    // Feedback is a OneX control-plane operation carrying the same device bearer.
    // Use the configured origin directly, just like device history recovery.
    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(20))
        .build()
    else {
        return issue_failure(operation, "internal", "issue_client_failed", "request", None);
    };
    let url = format!("{origin}/v1/edge/issues");
    let request = match route {
        IssueRequest::List(cursor) => {
            let request = client.get(url).query(&[("limit", "20")]);
            if let Some(cursor) = cursor { request.query(&[("cursor", cursor)]) } else { request }
        }
        IssueRequest::Submit(body) => client.post(url).json(&body),
        IssueRequest::Detail { id, before_revision } => {
            let request = client.get(format!("{url}/{id}"));
            if let Some(revision) = before_revision {
                request.query(&[("before_revision", revision)])
            } else {
                request
            }
        }
        IssueRequest::Comment { id, body, request_id } =>
            client.post(format!("{url}/{id}/activities")).header("Idempotency-Key", request_id).json(&body),
    };
    let response = match request.bearer_auth(&token).send().await {
        Ok(response) => response,
        Err(error) => {
            let reason = if error.is_timeout() { "issue_request_timeout" } else { "issue_transport_failed" };
            return issue_failure(operation, "upstream_error", reason, "request", None);
        }
    };
    let status = response.status();
    if !status.is_success() {
        let code = match status.as_u16() {
            401 => "unauthenticated",
            403 => "forbidden",
            404 => "not_found",
            409 => "conflict",
            429 => "rate_limited",
            422 | 413 => "invalid",
            _ => "upstream_error",
        };
        return issue_failure(operation, code, "issue_http_status", "response", Some(status.as_u16()));
    }
    match response.json::<Value>().await {
        Ok(_) if !writes && (ipc.state.expected_device_id.read().unwrap().as_deref() != Some(device) ||
            ipc.state.token.borrow().as_ref() != Some(&token)) =>
            issue_failure(operation, "conflict", "issue_identity_changed", "identity", None),
        Ok(data) => json!({"ok":true,"issues":data}),
        Err(_) => issue_failure(operation, "upstream_error", "issue_response_invalid", "decode", Some(status.as_u16())),
    }
}

fn issue_failure(operation: &str, code: &str, reason: &str, stage: &str, status: Option<u16>) -> Value {
    warn!(operation, reason_code = reason, stage, http_status = status.unwrap_or_default(), "feedback request failed");
    json!({"ok":false,"error":{
        "code":code,"message":"反馈请求失败",
        "detail":{"reason_code":reason,"stage":stage,"http_status":status}
    }})
}

async fn resume_device(ipc: &Ipc, origin: &str, session: &str) -> (Value, bool) {
    if ipc.state.token.borrow().is_some() && ipc.state.phase() != crate::state::Phase::Unauthenticated {
        return (err("conflict", "请先退出当前 OneX 账号"), false);
    }
    if ipc.launch.as_ref().is_some_and(LaunchCtx::has_open_agents) {
        return (err("agents_running", "请关闭当前账号的受管 Agent 后重新登录"), false);
    }
    let Some(store) = &ipc.credentials else { return (json!({"ok":true,"resumed":false}), false) };
    let Some(server) = ipc.server_url.as_deref().and_then(normalize_origin) else {
        return (err("invalid", "缺少 OneX Server 地址"), false);
    };
    if normalize_origin(origin).as_deref() != Some(&server) {
        return (err("invalid", "登录地址与本机服务配置不一致"), false);
    }
    let current = if ipc.state.token.borrow().is_some() {
        let Some(device_id) = ipc.state.expected_device_id.read().unwrap().clone() else {
            return (err("conflict", "请先退出当前 OneX 账号"), false);
        };
        Some(HistoryIdentity { device_id, device_key: ipc.state.device_key.bytes_for_keychain() })
    } else {
        None
    };
    match crate::device_history::resume(store.as_ref(), &server, session, current).await {
        Ok(None) => {
            if ipc.state.token.borrow().is_some() {
                return (err("conflict", "请先退出当前 OneX 账号"), false);
            }
            (json!({"ok":true,"resumed":false}), false)
        }
        Ok(Some(credentials)) => {
            if let Err(error) = store.save(&credentials) {
                warn!(%error, "could not save the recovered device");
                return (err("history_unavailable", "无法保存会话恢复所需的设备身份"), false);
            }
            (json!({"ok":true,"resumed":true,"device_id":credentials.device_id}), true)
        }
        Err(error) => {
            if error.downcast_ref::<reqwest::Error>().and_then(reqwest::Error::status)
                == Some(reqwest::StatusCode::NOT_FOUND)
                && ipc.state.token.borrow().is_some()
            {
                return (err("conflict", "本机设备无法与当前登录账号匹配"), false);
            }
            warn!(%error, "could not authenticate the retained history identity");
            (err("history_unavailable", "暂时无法恢复当前账号的本机会话"), false)
        }
    }
}

/// `device_id` 缺省时是旧用法／调试（只认 token，不落 Keychain）。带 `device_id` 时这是一次正常注册登录：
/// 和当前已生效的设备身份冲突就拒绝，否则先把这把内存里的私钥和新身份一起写 Keychain，再切换 token。
/// Keychain 写入失败整体失败，不让调用方以为已经能在重启后恢复身份。
fn login(ipc: &Ipc, token: String, server: Option<String>, device_id: Option<String>) -> Value {
    let token = token.trim().to_string();
    if token.is_empty() {
        return err("invalid", "token 不能为空");
    }
    if let Some(current) = ipc.state.token.borrow().as_ref() {
        if current == &token && ipc.state.expected_device_id.read().unwrap().as_ref() == device_id.as_ref() {
            return json!({"ok": true});
        }
        return err("conflict", "设备已登录，请先退出当前账号");
    }
    let Some(device_id) = device_id else {
        info!("device token updated via ipc (legacy, memory-only)");
        ipc.state.replace_token(Some(token));
        return json!({"ok": true});
    };
    let configured = ipc.server_url.as_deref().and_then(normalize_origin);
    let supplied = server.as_deref().and_then(normalize_origin);
    let Some(origin) = configured.filter(|origin| supplied.as_ref() == Some(origin)) else {
        return err("invalid", "登录地址与本机服务配置不一致");
    };
    if !device_id.starts_with("dev_")
        || device_id.len() > 64
        || !device_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return err("invalid", "设备标识无效");
    }
    if let Some(store) = &ipc.credentials {
        let creds = DeviceCredentials {
            server: origin,
            device_id: device_id.clone(),
            device_token: token.clone(),
            device_key: ipc.state.device_key.bytes_for_keychain(),
        };
        if store.save(&creds).is_err() {
            return err("internal", "无法把设备身份写入系统钥匙串");
        }
        info!(%device_id, "device credentials persisted to keychain");
    }
    *ipc.state.expected_device_id.write().unwrap() = Some(device_id.clone());
    ipc.state.replace_token(Some(token));
    json!({"ok": true})
}

pub fn normalize_origin(value: &str) -> Option<String> {
    let url = reqwest::Url::parse(value).ok()?;
    if !matches!(url.scheme(), "https" | "http")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

/// 注销：Keychain 条目删不掉就整体失败，不报告"已注销"；成功后清断流所需的内存状态，
/// 和 shutdown 一样让调用方知道要重新拉起 onexd（打包环境由 LaunchAgent 负责，手工调试自己重新执行）。
fn logout(ipc: &Ipc) -> (Value, bool) {
    if ipc.launch.as_ref().is_some_and(LaunchCtx::has_open_agents) {
        return (err("agents_running", "请关闭当前账号的受管 Agent 后退出"), false);
    }
    if let Some(store) = &ipc.credentials {
        if let Err(error) = preserve_logout_history(ipc, store.as_ref()) {
            warn!(%error, "could not retain history before logging out");
            return (err("history_unavailable", "无法保存会话恢复所需的设备身份"), false);
        }
        if store.clear().is_err() {
            return (err("internal", "无法清除系统钥匙串里的设备身份"), false);
        }
    }
    info!("device logged out via ipc; shutting down for a clean restart");
    if let Err(e) = ipc.state.lease.cutoff("logout", None) {
        warn!(error = %format!("{e:#}"), "could not persist logout cutoff");
    }
    *ipc.state.config.write().unwrap() = Default::default();
    ipc.state.secrets.write().unwrap().clear();
    ipc.state.launch_tokens.write().unwrap().clear();
    ipc.state.claude_history.write().unwrap().clear();
    ipc.state.codex_history.write().unwrap().clear();
    ipc.state.kimi_history.write().unwrap().clear();
    ipc.state.desktop_sessions.clear();
    ipc.state.workbuddy_turns.clear();
    ipc.state.active_session.write().unwrap().take();
    ipc.state.replace_token(None);
    (json!({"ok": true}), true)
}

fn preserve_logout_history(ipc: &Ipc, store: &dyn CredentialStore) -> Result<()> {
    let Some(device_id) = ipc.state.expected_device_id.read().unwrap().clone() else { return Ok(()) };
    let Some(server) = ipc.server_url.as_deref().and_then(normalize_origin) else { return Ok(()) };
    let identity = HistoryIdentity { device_id, device_key: ipc.state.device_key.bytes_for_keychain() };
    let conn = ipc.state.conn.lock().unwrap();
    if let (Some(device), Some(tenant_id), Some(user_id)) = (&conn.device_id, &conn.tenant_id, &conn.user_id)
        && device == &identity.device_id
    {
        return store.save_history(&HistoryScope { server: &server, tenant_id, user_id }, &identity);
    }
    drop(conn);
    let mut pending = store.load_unscoped_history(&server)?;
    if !pending.iter().any(|known| known.device_id == identity.device_id) {
        // Leave headroom under the Windows credential record size limit.
        anyhow::ensure!(pending.len() < 8, "too many device keys awaiting account verification");
        pending.push(identity);
        store.save_unscoped_history(&server, &pending)?;
    }
    Ok(())
}

async fn install_agent(
    ipc: &Ipc,
    ctx: &LaunchCtx,
    release: &onex_core::ws::AgentRelease,
    access: Option<crate::managed_runtime::ArtifactAccess<'_>>,
    preparation: &Preparing,
) -> Result<PathBuf> {
    let root = ctx.home.join("agents").join(&release.agent);
    let lock = crate::agent_install::lock(&root)?;
    crate::agent_install::recover(&root)?;
    let state = ipc.state.clone();
    let approved = release.clone();
    let still_allowed = move || {
        let pooled = state.pool_launch_config();
        let config = state.config.read().unwrap();
        let config = pooled.as_ref().unwrap_or(&config);
        !config.policy_blocked && config.agents.contains(&approved)
    };
    let cached = crate::managed_runtime::cache_path(&ctx.home, &release.agent, release);
    // Older Edges can retain the signed application after removing its installer.
    // Keep that layout until a new version is chosen, including vendor logs next to the old application.
    if !cached.try_exists()? && crate::desktop_bundle::Bundle::for_release(release).is_some()
        && crate::managed_runtime::cache_ready(&ctx.home, release)
    {
        let program = crate::desktop_bundle::executable(release, cached, ipc.server_url.as_deref()).await?;
        anyhow::ensure!(still_allowed(), "approved release changed during preparation");
        return Ok(program);
    }
    let image = crate::managed_runtime::resolve_with_progress(
        &ctx.home, &ctx.http, std::slice::from_ref(release), &release.agent, &release.os, &release.arch,
        access, |progress| preparation.progress(progress),
    ).await?;
    crate::agent_install::activate(&root, release, image, ipc.server_url.as_deref(), lock, still_allowed).await
}

fn start_download(ipc: &Arc<Ipc>, agent: &str) -> Value {
    let Some(ctx) = ipc.launch.as_ref() else {
        return err("invalid", "这个 onexd 不支持下载 Agent");
    };
    let Some(token) = ipc.state.token.borrow().clone() else {
        return err("unauthenticated", "还没有登录，请先登录 OneX");
    };
    if !LAUNCHABLE_AGENTS.contains(&agent) {
        return err("agent_not_allowed", "没有可用的受管发行版本");
    }
    let (os, arch) = (onex_core::ipc::os_name(), onex_core::ipc::arch_name());
    let release = {
        let pool = ipc.state.pool_launch_config();
        let cfg = ipc.state.config.read().unwrap();
        let cfg = pool.as_ref().unwrap_or(&cfg);
        if cfg.policy_blocked {
            return err("agent_not_allowed", "设备策略尚未成功同步");
        }
        let Ok(release) = crate::managed_runtime::select(&cfg.agents, agent, os, arch) else {
            return err("agent_not_allowed", "没有可用的受管发行版本");
        };
        if cfg.agent_cache && !crate::managed_runtime::is_server_artifact(release) {
            return err("agent_not_allowed", "当前发行没有可用的 Server 缓存地址");
        }
        release.clone()
    };
    let Some(preparation) = ctx.try_prepare(PreparationKind::Download, agent) else {
        return err("agent_preparation_busy", "已有下载任务，或同一 Agent 正在准备，请稍后重试");
    };
    if !ctx.can_replace_agent(&release) {
        return err("agents_running", "请先结束正在运行的 Agent，再更新");
    }
    preparation.bind_release(&release.id);
    ctx.download_failed.lock().unwrap().remove(agent);
    let version = release.version.clone();
    let ipc = ipc.clone();
    tokio::spawn(async move {
        let Some(ctx) = ipc.launch.as_ref() else { return };
        let access = ipc
            .server_url
            .as_deref()
            .map(|origin| crate::managed_runtime::ArtifactAccess { origin, device_token: &token });
        let result = tokio::select! {
            _ = ipc.shutdown.cancelled() => return,
            result = install_agent(&ipc, ctx, &release, access, &preparation) => result,
        };
        if result.is_err() {
            ctx.download_failed.lock().unwrap().insert(release.agent, release.id);
        }
    });
    json!({"ok": true, "version": version})
}

async fn cave_tool(ipc: &Ipc, launch_id: &str, capability: &str, release: &str, cave: &str, draft: Option<&str>) -> Value {
    use subtle::ConstantTimeEq;
    if draft.is_some_and(|id| !crate::cave_progress::valid_draft_id(id)) { return err("invalid","草稿 ID 无效"); }
    if !crate::cave_progress::valid_id(cave) {
        return err("invalid", "洞天 ID 无效");
    }
    let (Some(ctx), Some(origin), Some(token)) = (&ipc.launch, &ipc.server_url, ipc.state.token.borrow().clone()) else {
        return err("unauthenticated", "请连接 OneX 后重试");
    };
    let (agent, model_token, stop) = {
        let running = ctx.running.lock().unwrap();
        let Some(run) = running.get(launch_id).filter(|run| run.progress.as_ref().is_some_and(|grant|
            grant.release_id == release && (draft.is_none() || grant.mode == crate::hosted_search::McpMode::LntnDrafts)
                && bool::from(grant.capability.as_bytes().ct_eq(capability.as_bytes())))) else {
            return err("forbidden","当前受管启动没有洞天进度权限");
        };
        (run.agent.clone(),run.token.clone(),run.stop.clone())
    };
    {
        let cfg = ipc.state.config.read().unwrap();
        let selected = crate::tools::select(&cfg.tools,&agent,onex_core::ipc::os_name(),onex_core::ipc::arch_name());
        if cfg.policy_blocked || !selected.iter().any(|r| r.id == release && if draft.is_some() {
            crate::cave_progress::is_draft_release(r)
        } else { crate::cave_progress::is_release(r) }) {
            return err("forbidden","洞天包授权已变化");
        }
    }
    let session = ipc.state.launch_tokens.read().unwrap().get(&model_token).and_then(|binding| {
        match &binding.first_native_session {
            Some(first) => first.borrow().clone(),
            None => Some(binding.session_id.clone()),
        }
    });
    let Some(session) = session else { return err("not_found","原生会话尚未登记，请稍后查询") };
    let result = tokio::select! {
        biased;
        _ = stop.cancelled() => return err("forbidden","受管启动已结束"),
        _ = ipc.shutdown.cancelled() => return err("forbidden","设备连接已结束"),
        response = crate::cave_progress::forward(origin,&token,release,&session,cave,draft) => response,
    };
    match result {
        Ok((reqwest::StatusCode::OK, detail)) if draft.is_some() && detail["id"].as_str() == draft && detail["cave_id"] == cave =>
            json!({"ok":true,"draft":detail}),
        Ok((reqwest::StatusCode::OK, progress)) if draft.is_none() && progress["cave_id"] == cave && progress["revision"].is_u64() && progress["task_counts"].is_object() =>
            json!({"ok":true,"progress":progress}),
        Ok((reqwest::StatusCode::NOT_FOUND,_)) => err("not_found","当前会话找不到获准的目标"),
        Ok((reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::UNAUTHORIZED,_)) => err("forbidden","当前没有查询洞天的权限"),
        Ok((status, _)) => {
            warn!(http_status = status.as_u16(), "unexpected cave progress response");
            err("unavailable", "OneX 服务当前无法返回洞天进度")
        }
        Err(error) => {
            let stage = if error.is::<reqwest::Error>() { "transport" } else { "response" };
            warn!(stage, "cave progress request failed");
            err("unavailable", "OneX 服务当前无法返回洞天进度")
        }
    }
}

async fn work_tool(ipc: &Ipc, launch_id: &str, capability: &str, release: &str,
    action: onex_core::ipc::WorkItemAction, input: &Value) -> Value {
    use subtle::ConstantTimeEq;
    let Some(input) = crate::cave_progress::work_input(action, input) else {
        return err("invalid", "请检查工作项参数");
    };
    let (Some(ctx), Some(origin), Some(token)) = (&ipc.launch, &ipc.server_url, ipc.state.token.borrow().clone()) else {
        return err("unauthenticated", "请连接 OneX 后重试");
    };
    let (agent, model_token, stop) = {
        let running = ctx.running.lock().unwrap();
        let Some(run) = running.get(launch_id).filter(|run| run.progress.as_ref().is_some_and(|grant|
            grant.release_id == release && grant.work
                && bool::from(grant.capability.as_bytes().ct_eq(capability.as_bytes())))) else {
            return err("forbidden", "当前受管启动没有工作项动作权限");
        };
        (run.agent.clone(), run.token.clone(), run.stop.clone())
    };
    {
        let cfg = ipc.state.config.read().unwrap();
        let selected = crate::tools::select(&cfg.tools, &agent, onex_core::ipc::os_name(), onex_core::ipc::arch_name());
        if cfg.policy_blocked || !selected.iter().any(|r| r.id == release && crate::cave_progress::is_work_release(r)) {
            return err("forbidden", "工作项动作授权已变化");
        }
    }
    let session = ipc.state.launch_tokens.read().unwrap().get(&model_token).and_then(|binding| {
        match &binding.first_native_session {
            Some(first) => first.borrow().clone(),
            None => Some(binding.session_id.clone()),
        }
    });
    let Some(session) = session else { return err("not_found", "原生会话尚未登记，请稍后重试") };
    let start_location = if action == onex_core::ipc::WorkItemAction::Start {
        let device = ipc.state.expected_device_id.read().unwrap().clone();
        let device = device.or_else(|| ipc.state.conn.lock().unwrap().device_id.clone());
        let Some(device) = device else { return err("unauthenticated", "当前设备身份尚未确认") };
        let session_input = json!({"session_id":session});
        let result = tokio::select! {
            biased;
            _ = stop.cancelled() => return err("forbidden", "受管启动已结束"),
            _ = ipc.shutdown.cancelled() => return err("forbidden", "设备连接已结束"),
            response = tokio::time::timeout(std::time::Duration::from_secs(3),
                crate::cave_progress::forward_session(origin, &token, release, &session,
                    onex_core::ipc::SessionAction::Read, &session_input)) => match response {
                        Ok(response) => response,
                        Err(_) => return err("unavailable", "核对工作空间超时"),
                    },
        };
        let detail = match result {
            Ok((reqwest::StatusCode::OK, detail)) => detail,
            Ok((reqwest::StatusCode::NOT_FOUND, _)) => {
                return err("not_found", "当前会话没有已登记的工作空间");
            }
            Ok((reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN, _)) => {
                return err("forbidden", "当前没有操作这件工作项的权限");
            }
            _ => return err("unavailable", "无法核对当前会话的工作空间"),
        };
        let Some(detail) = crate::cave_progress::session_receipt(
            onex_core::ipc::SessionAction::Read, &session_input, &session, detail,
        ) else {
            return err("unavailable", "当前会话回执无效");
        };
        let Some(workspace) = detail["workspace_id"].as_str().filter(|id| !id.is_empty()) else {
            return err("not_found", "当前会话没有已登记的工作空间");
        };
        Some((workspace.to_owned(), device))
    } else {
        None
    };
    let start_location = start_location.as_ref().map(|(workspace, device)| (workspace.as_str(), device.as_str()));
    let result = tokio::select! {
        biased;
        _ = stop.cancelled() => return err("forbidden", "受管启动已结束"),
        _ = ipc.shutdown.cancelled() => return err("forbidden", "设备连接已结束"),
        response = crate::cave_progress::forward_work(origin, &token, release, &session, action, &input,
            start_location.map(|(workspace, _)| workspace)) => response,
    };
    match result {
        Ok((status, detail))
            if crate::cave_progress::work_status_accepted(action, status)
                && crate::cave_progress::work_receipt(action, &input, &detail, start_location) =>
        {
            json!({"ok": true, "work": detail})
        }
        Ok((reqwest::StatusCode::NOT_FOUND, _)) => err("not_found", "当前会话找不到这件工作项"),
        Ok((reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::UNAUTHORIZED, _)) => {
            err("forbidden", "当前没有操作这件工作项的权限")
        }
        Ok((reqwest::StatusCode::CONFLICT, _)) => err("conflict", "工作项状态已变化，请重新读取后再试"),
        Ok((status, _)) => {
            warn!(http_status = status.as_u16(), "unexpected work item response");
            err("unavailable", "OneX 服务当前无法处理工作项动作")
        }
        Err(error) => {
            let stage = if error.is::<reqwest::Error>() { "transport" } else { "response" };
            warn!(stage, "work item request failed");
            err("unavailable", "OneX 服务当前无法处理工作项动作")
        }
    }
}

async fn session_tool(ipc: &Ipc, launch_id: &str, capability: &str, release: &str,
    action: onex_core::ipc::SessionAction, input: &Value) -> Value {
    use subtle::ConstantTimeEq;
    let Some(input) = crate::cave_progress::session_input(action, input) else {
        return err("invalid", "请检查会话参数");
    };
    let (Some(ctx), Some(origin), Some(token)) = (&ipc.launch, &ipc.server_url, ipc.state.token.borrow().clone()) else {
        return err("unauthenticated", "请连接 OneX 后重试");
    };
    let (agent, model_token, stop) = {
        let running = ctx.running.lock().unwrap();
        let Some(run) = running.get(launch_id).filter(|run| run.progress.as_ref().is_some_and(|grant|
            grant.release_id == release && grant.session
                && bool::from(grant.capability.as_bytes().ct_eq(capability.as_bytes())))) else {
            return err("forbidden", "当前受管启动没有会话互联权限");
        };
        (run.agent.clone(), run.token.clone(), run.stop.clone())
    };
    {
        let cfg = ipc.state.config.read().unwrap();
        let selected = crate::tools::select(&cfg.tools, &agent, onex_core::ipc::os_name(), onex_core::ipc::arch_name());
        if cfg.policy_blocked || !selected.iter().any(|r| r.id == release && crate::cave_progress::is_work_release(r)) {
            return err("forbidden", "会话互联授权已变化");
        }
    }
    let session = ipc.state.launch_tokens.read().unwrap().get(&model_token).and_then(|binding| {
        match &binding.first_native_session {
            Some(first) => first.borrow().clone(),
            None => Some(binding.session_id.clone()),
        }
    });
    let Some(session) = session else { return err("not_found", "原生会话尚未登记，请稍后重试") };
    let result = tokio::select! {
        biased;
        _ = stop.cancelled() => return err("forbidden", "受管启动已结束"),
        _ = ipc.shutdown.cancelled() => return err("forbidden", "设备连接已结束"),
        response = crate::cave_progress::forward_session(origin, &token, release, &session, action, &input) => response,
    };
    match result {
        Ok((reqwest::StatusCode::OK | reqwest::StatusCode::CREATED, detail)) => {
            match crate::cave_progress::session_receipt(action, &input, &session, detail) {
                Some(detail) => json!({"ok": true, "session": detail}),
                None => err("unavailable", "会话回执与本次请求不匹配"),
            }
        }
        Ok((reqwest::StatusCode::NOT_FOUND, _)) => err("not_found", "当前会话找不到这个会话"),
        Ok((reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::UNAUTHORIZED, _)) => {
            err("forbidden", "当前没有查看或联系这个会话的权限")
        }
        Ok((status, _)) => {
            warn!(http_status = status.as_u16(), "unexpected session tool response");
            err("unavailable", "OneX 服务当前无法处理会话动作")
        }
        Err(error) => {
            let stage = if error.is::<reqwest::Error>() { "transport" } else { "response" };
            warn!(stage, "session tool request failed");
            err("unavailable", "OneX 服务当前无法处理会话动作")
        }
    }
}

async fn hosted_search(
    ipc: &Ipc,
    launch_id: &str,
    capability: &str,
    release: &str,
    query: &str,
    limit: u8,
    key: &str,
) -> Value {
    use reqwest::StatusCode;
    use std::time::Duration;
    use subtle::ConstantTimeEq;

    if !crate::hosted_search::input_valid(query, limit)
        || key.len() != 64
        || !key.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return err("invalid", "查询词或结果数量无效");
    }
    let (Some(ctx), Some(origin)) = (&ipc.launch, &ipc.server_url) else {
        return err("unauthenticated", "没有可用的 OneX 服务");
    };
    let Some(device_token) = ipc.state.token.borrow().clone() else {
        return err("unauthenticated", "请重新登录 OneX");
    };
    let (agent, model_capability, stop) = {
        let running = ctx.running.lock().unwrap();
        let Some(launch) = running.get(launch_id).filter(|launch| {
            launch.search.as_ref().is_some_and(|search| {
                bool::from(search.capability.as_bytes().ct_eq(capability.as_bytes()))
                    && search.releases.iter().any(|id| id == release)
            })
        }) else {
            return err("forbidden", "当前受管启动没有该搜索工具权限");
        };
        (launch.agent.clone(), launch.token.clone(), launch.stop.clone())
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    loop {
        {
            let cfg = ipc.state.config.read().unwrap();
            if cfg.policy_blocked
                || cfg.balance_stopped()
                || !crate::hosted_search::select(&cfg, &agent).any(|r| r.id == release)
            {
                return err("forbidden", "当前能力合约已停止搜索授权");
            }
        }
        if stop.is_cancelled() || ipc.shutdown.is_cancelled() {
            return err("forbidden", "受管启动已结束");
        }
        let session = {
            let launches = ipc.state.launch_tokens.read().unwrap();
            let Some(binding) = launches.get(&model_capability) else {
                return err("forbidden", "受管启动已结束");
            };
            match &binding.first_native_session {
                Some(pending) => pending.borrow().clone(),
                None => Some(binding.session_id.clone()),
            }
        };
        if let Some(session) = session {
            let session = {
                let mut running = ctx.running.lock().unwrap();
                let Some(search) = running.get_mut(launch_id).and_then(|launch| launch.search.as_mut()) else {
                    return err("forbidden", "受管启动已结束");
                };
                if search.sessions.len() >= 65536 && !search.sessions.contains_key(key) {
                    return err("conflict", "受管启动的搜索调用已达上限");
                }
                search.sessions.entry(key.to_owned()).or_insert(session).clone()
            };
            let result = tokio::select! {
                _ = stop.cancelled() => return err("forbidden", "受管启动已结束"),
                _ = ipc.shutdown.cancelled() => return err("forbidden", "受管启动已结束"),
                result = crate::hosted_search::forward(&ctx.http, origin, &device_token, release, key, &session, query, limit) => result,
            };
            match result {
                Ok((StatusCode::OK, value)) if value["results"].is_array() => {
                    return json!({"ok":true,"results":value["results"]});
                }
                Ok((StatusCode::NOT_FOUND, value))
                    if value["error"]["detail"]["reason"] == "session_not_registered" => {}
                Ok((StatusCode::OK, value)) if value["receipt"].is_object() => {
                    return json!({"ok":true,"receipt":value["receipt"]});
                }
                Ok((StatusCode::ACCEPTED, _)) => return err("conflict", "搜索仍在结算，请勿新建调用"),
                Ok((StatusCode::FORBIDDEN, value)) => {
                    let message = match value["error"]["detail"]["reason"].as_str() {
                        Some("balance") => "橡皮余额不足，未执行搜索",
                        Some("quota") => "可用配额不足，未执行搜索",
                        _ => "当前能力合约不允许搜索",
                    };
                    return err("forbidden", message);
                }
                Ok((StatusCode::CONFLICT, value)) if value["error"]["detail"]["reason"] == "search_lease_required" => {
                    return err("conflict", "还没有可用于搜索的商业租约");
                }
                Ok((StatusCode::BAD_GATEWAY, _)) => return err("upstream_error", "搜索未完成"),
                _ => return err("upstream_error", "未能确认搜索结果，请勿自动重试这笔调用"),
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return err("conflict", "原生会话尚未登记，暂不能使用搜索");
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
}

async fn launch(
    ipc: &Ipc,
    socket: &Path,
    agent: &str,
    program: Option<&str>,
    cwd: &str,
    env: &std::collections::BTreeMap<String, String>,
    model: Option<&str>,
    agent_version: Option<&str>,
    delegation_id: Option<(&str, bool)>,
) -> Value {
    let (Some(ctx), Some(router_addr)) = (&ipc.launch, &ipc.router_addr) else {
        return err("invalid", "这个 onexd 不支持启动 Agent");
    };
    let desktop = crate::desktop_bundle::Bundle::manages(agent);
    let Some(protocol) = AgentProtocol::for_agent(agent).filter(|_| {
        let desktop_supported = cfg!(all(target_os = "macos", target_arch = "aarch64"))
            || (matches!(agent, "deepseek-desktop" | "workbuddy")
                && ipc.server_url.as_deref().is_some_and(crate::desktop_bundle::windows_desktop_available));
        LAUNCHABLE_AGENTS.contains(&agent) && (!desktop || desktop_supported)
    }) else {
        return err("agent_not_allowed", &format!("OneX 暂不支持启动 {agent}"));
    };
    {
        let pool = ipc.state.pool_launch_config();
        let config = ipc.state.config.read().unwrap();
        let config = pool.as_ref().unwrap_or(&config);
        if config.policy_blocked {
            return err("agent_not_allowed", "设备策略尚未成功同步");
        }
        if program.is_some() && (agent != "claude-code" || config.requires_managed_launch()) {
            return err("agent_not_allowed", "该 Agent 需要使用已批准的受管发行版本");
        }
    }
    if ipc.state.token.borrow().is_none() {
        return err("unauthenticated", "还没有登录，请先登录 OneX");
    }
    // CLI agents (non-desktop) must have a valid working directory before launch.
    // Desktop agents have an in-app directory picker; CLI agents do not.
    if !desktop {
        let cwd_path = std::path::Path::new(cwd);
        if cwd.is_empty() || !cwd_path.is_absolute() || !cwd_path.is_dir() {
            return err("cwd_required", "请先选择工作目录再启动 Agent");
        }
    }
    // 处于 cutoff 且没有租约时，启动 Agent 立即申请一次租约，不等下一个 60 秒窗口（v0.13）。
    ipc.state.lease.request_lease_now();
    let Some(preparation) = ctx.try_prepare(PreparationKind::Launch, agent) else {
        return err("agent_preparation_busy", "已有启动任务，或同一 Agent 正在准备，请稍后重试");
    };
    if desktop && ctx.running.lock().unwrap().values().any(|launch| launch.agent == agent) {
        return err("conflict", "该桌面 Agent 已在运行");
    }
    let (os, arch) = (onex_core::ipc::os_name(), onex_core::ipc::arch_name());
    let (approved, mut tool_releases, mut search_releases) = {
        let pool = ipc.state.pool_launch_config();
        let cfg = ipc.state.config.read().unwrap();
        let cfg = pool.as_ref().unwrap_or(&cfg);
        if cfg.policy_blocked {
            return err("agent_not_allowed", "设备策略尚未成功同步");
        }
        if cfg.balance_stopped() {
            return err("balance_exhausted", "OneX 橡皮余额已用完，请联系管理员充值。");
        }
        let approved = if program.is_none() {
            let Ok(release) = crate::managed_runtime::select(&cfg.agents, agent, os, arch) else {
                return err("agent_not_allowed", "没有可用的受管发行版本");
            };
            if cfg.agent_cache && !crate::managed_runtime::is_server_artifact(release) {
                return err("agent_not_allowed", "当前发行没有可用的 Server 缓存地址");
            }
            let root = ctx.home.join("agents").join(agent);
            let selected = if crate::agent_install::pending(&root, release) {
                let Some(installed) = crate::managed_runtime::installed_authorized(&ctx.home, &cfg.agents, release) else {
                    return err("update_required", "当前安装版本已不在授权范围，请先更新 Agent");
                };
                installed
            } else { release };
            if cfg.agent_cache && !crate::managed_runtime::is_server_artifact(selected) {
                return err("agent_not_allowed", "当前发行没有可用的 Server 缓存地址");
            }
            Some(selected.clone())
        } else {
            None
        };
        let tools: Vec<_> = crate::tools::select(&cfg.tools, agent, os, arch).into_iter().cloned().collect();
        let searches = crate::hosted_search::select(&cfg, agent).cloned().collect::<Vec<_>>();
        (approved, tools, searches)
    };
    // A delegated launch has only its signed model budget; independently paid tools are not part of that grant.
    if delegation_id.is_some() {
        tool_releases.clear();
        search_releases.clear();
    }
    // program 不填：按 Server 下发的发行目录自己选型、下载、校验并原子缓存；program 填了就是旧 PATH 用法。
    let device_token = ipc.state.token.borrow().clone();
    let access = ipc
        .server_url
        .as_deref()
        .zip(device_token.as_deref())
        .map(|(origin, device_token)| crate::managed_runtime::ArtifactAccess { origin, device_token });
    let (resolved_program, claude_engine) = if let Some(release) = &approved {
        preparation.bind_release(&release.id);
        if !ctx.can_replace_agent(release) {
            return err("agents_running", "请先结束正在运行的 Agent，再更新");
        }
        let acquire = async {
            let program = install_agent(ipc, ctx, release, access, &preparation).await?;
            let engine = if agent == "claude-desktop" {
                Some(crate::managed_runtime::resolve_claude_engine(&ctx.home, release, access).await?)
            } else {
                None
            };
            Ok::<_, anyhow::Error>((program, engine))
        };
        match tokio::select! {
            _ = ipc.shutdown.cancelled() => return err("unauthenticated", "请重新登录 OneX"),
            result = acquire => result,
        } {
            Ok(path) => path,
            Err(error) => {
                warn!(agent, version = %release.version, error = %error, "managed agent artifact resolution failed");
                return err("upstream_error", "无法下载或校验受管 Agent 制品");
            }
        }
    } else {
        (PathBuf::from(program.expect("legacy launch provides a program")), None)
    };
    let installed_tools = if tool_releases.is_empty() {
        Vec::new()
    } else {
        let Some(access) = ipc.server_url.as_deref().zip(device_token.as_deref()) else {
            return err("unauthenticated", "没有可用于取得受管工具的设备身份");
        };
        match tokio::select! {
            _ = ipc.shutdown.cancelled() => return err("unauthenticated", "请重新登录 OneX"),
            result = crate::tools::download(access.0, access.1, &tool_releases) => result,
        } {
            Ok(tools) => tools,
            Err(error) => {
                let stage = error.stage();
                let reason_code = error.reason_code();
                let http_status = error.http_status();
                warn!(
                    agent,
                    stage,
                    reason_code,
                    http_status = http_status.unwrap_or(0),
                    "managed tool bundle resolution failed"
                );
                return json!({ "ok": false, "error": {
                    "code": "upstream_error", "message": "无法下载或校验受管工具制品",
                    "detail": { "stage": stage, "reason_code": reason_code, "http_status": http_status }
                }});
            }
        }
    };
    let _identity = ipc.identity_transition.lock().await;
    if ipc.shutdown.is_cancelled()
        || device_token.is_none()
        || ipc.state.token.borrow().as_deref() != device_token.as_deref()
        || ipc.state.phase() == crate::state::Phase::Unauthenticated
    {
        return err("unauthenticated", "请重新登录 OneX");
    }
    if ctx.has_previous_cli() {
        return err("agents_running", "请先关闭 Edge 重启前仍在运行的受管 Agent");
    }
    let program = resolved_program.to_string_lossy().into_owned();
    let program = program.as_str();
    let tools_current = |cfg: &crate::state::ConfigSnapshot| {
        delegation_id.is_some() || crate::tools::select(&cfg.tools, agent, os, arch).into_iter().eq(tool_releases.iter())
            && crate::hosted_search::select(cfg, agent).eq(search_releases.iter())
    };
    // 别名候选：精确名字的路由；通配路由用它固定的上游模型名（server 的 MVP seed 是 `*` → Qwen3.8-27B）
    let (models, routable, deepseek_models, model_limits, model_pinned) = {
        let pool = ipc.state.pool_launch_config();
        let cfg = ipc.state.config.read().unwrap();
        let cfg = pool.as_ref().unwrap_or(&cfg);
        if cfg.policy_blocked {
            return err("agent_not_allowed", "设备策略尚未成功同步");
        }
        if !tools_current(&cfg) {
            return err("agent_not_allowed", "受管工具授权已变化，请重试");
        }
        if approved.is_none() && cfg.requires_managed_launch() {
            return err("agent_not_allowed", "该能力合约要求使用已批准的受管发行版本");
        }
        if let Some(release) = &approved
            && !cfg.agents.contains(release)
        {
            return err("agent_not_allowed", "受管发行已变化，请重试");
        }
        let deepseek_models = if agent == "deepseek-desktop" { deepseek_model_choices(&cfg) } else { Vec::new() };
        let compatible = || cfg.routes.iter().filter(|route| protocol.accepts_upstream(&route.protocol));
        let exact = compatible().filter(|route| !route.model.ends_with('*')).map(|route| route.model.as_str());
        let wildcard = compatible().filter_map(|route| {
            let prefix = route.model.strip_suffix('*')?;
            route.upstream_model.as_deref().filter(|model| model.starts_with(prefix))
        });
        let mut seen = HashSet::new();
        let (models, routable) = if agent == "deepseek-desktop" {
            (
                deepseek_models.iter().map(|item| item.name.clone()).collect::<Vec<_>>(),
                model.is_some_and(|name| deepseek_models.iter().any(|item| item.name == name)),
            )
        } else {
            (
                exact
                    .chain(wildcard)
                    .filter(|name| protocol.select_agent_route(cfg, name, Some(agent)).is_some())
                    .filter(|name| seen.insert(*name))
                    .map(str::to_owned)
                    .collect(),
                model.is_some_and(|name| protocol.select_agent_route(cfg, name, Some(agent)).is_some()),
            )
        };
        let model_limits = if pool.is_none() && matches!(agent, "codex" | "kimi-code") {
            models
                .iter()
                .map(String::as_str)
                .chain(model)
                .filter_map(|name| {
                    let route = protocol.select_agent_route(cfg, name, Some(agent))?;
                    cfg.model_limits.get(&route.model_id).copied().map(|limits| (name.to_owned(), limits))
                })
                .collect()
        } else {
            BTreeMap::new()
        };
        (models, routable, deepseek_models, model_limits, pool.is_some())
    };
    let model = match model {
        Some(m) if routable => m.to_string(),
        Some(m) => {
            return err("model_not_allowed", &format!("模型 {m} 对此 Agent 不可用，可用的有：{}", models.join("、")));
        }
        None => match models.first() {
            Some(m) => m.clone(),
            None if agent == "claude-desktop" => return err("no_compatible_model", "当前没有可用于 Claude Desktop 的已授权路由；需要 Anthropic Messages 或可转换的 OpenAI Chat 路由。"),
            None => {
                return err(
                    "model_not_allowed",
                    "此 Agent 没有可用的默认模型。请显式指定合约允许的模型，或联系管理员检查路由。",
                );
            }
        },
    };
    let agent_version = approved.as_ref().map(|release| release.version.as_str()).or(agent_version);
    let local_token = crate::id::token();
    if desktop {
        let owner = ipc
            .state
            .conn
            .lock()
            .unwrap()
            .device_id
            .clone()
            .or_else(|| ipc.state.expected_device_id.read().unwrap().clone());
        let Some(owner) = owner else { return err("unauthenticated", "请先连接 OneX Server") };
        let model_bearer = (agent == "workbuddy").then(crate::id::token);
        return start_desktop(
            ipc,
            ctx,
            crate::desktop_launch::Request {
                owner: &owner,
                home: &ctx.home,
                agent,
                entry: &resolved_program,
                cwd: Path::new(cwd),
                token: &local_token,
                model_bearer: model_bearer.as_deref(),
                router: router_addr,
                model: &model,
                model_choices: &models,
                deepseek_models: &deepseek_models,
                tools: &installed_tools,
            },
            approved.as_ref().expect("desktop launch always has an approved release"),
            claude_engine.as_ref().map(|(path, engine)| (path.as_path(), *engine)),
            &tool_releases,
        )
        .await;
    }
    let r = crate::launch::Request {
        agent,
        home: &ctx.home,
        router_addr,
        local_token: &local_token,
        model: &model,
        program: Path::new(program),
        cwd: Path::new(cwd),
        client_env: env,
    };
    let prepared = if agent == "kimi-code" {
        let include_history = !ctx.running.lock().unwrap().values().any(|launch| launch.agent == agent);
        if model_pinned {
            crate::kimi_launch::prepare_kimi_code_with_history(&r, include_history)
        } else {
            crate::kimi_launch::prepare_kimi_code_with_model_choices(&r, include_history, &models, &model_limits)
        }
    } else if agent == "codex" && !model_pinned {
        crate::codex_launch::prepare_with_models(&r, &models, &model_limits)
    } else if agent == "claude-code" && !model_pinned {
        crate::launch::prepare_with_model_choices(&r, &models)
    } else {
        crate::launch::prepare(&r)
    };
    match prepared {
        Ok(mut l) => {
            let search = (!search_releases.is_empty()).then(|| SearchAccess {
                capability: crate::id::token(),
                releases: search_releases.iter().map(|r| r.id.clone()).collect(),
                sessions: HashMap::new(),
            });
            let search_config = search.as_ref().map(|access| crate::tools::SearchLaunch {
                socket,
                capability: &access.capability,
                releases: &search_releases,
            });
            let host = approved.as_ref().and_then(crate::cave_capabilities::qualification);
            let progress = host.is_some_and(|h| h.progress).then(|| tool_releases.iter().filter(|r| crate::cave_progress::is_release(r))
                .max_by_key(|r| (crate::cave_progress::is_workflow_release(r), crate::cave_progress::is_draft_release(r)))).flatten()
                .map(|r| crate::hosted_search::McpConfig {
                    socket: socket.into(), launch_id: l.launch_id.clone(), release_id: r.id.clone(), name: r.name.clone(),
                    capability: crate::id::token(), mode: if host.is_some_and(|h| h.draft_inspect) && crate::cave_progress::is_draft_release(r) {
                        crate::hosted_search::McpMode::LntnDrafts
                    } else { crate::hosted_search::McpMode::CaveProgress },
                    work: host.is_some_and(|h| h.work_actions) && crate::cave_progress::is_work_release(r),
                    session: host.is_some_and(|h| h.session_interconnect) && crate::cave_progress::is_work_release(r),
                });
            if let Err(error) = crate::tools::apply(agent, &mut l, &installed_tools, search_config, progress.as_ref()) {
                let _ = crate::launch::finish(&ctx.home, &l.launch_id);
                warn!(agent, %error, "could not prepare managed tools");
                return err("invalid", "无法加载受管工具");
            }
            let mut delegation_stdin = None;
            let mut checked_directory = None;
            let delegation = if let Some((id, private_stdin)) = delegation_id {
                let origin = ipc.server_url.as_deref().unwrap_or("");
                let device = ipc.state.conn.lock().unwrap().device_id.clone().unwrap_or_default();
                l.session_id = crate::native_capture::session_id(&device, "member-delegation", id);
                let token = device_token.as_deref().unwrap_or("");
                let setup = async {
                    let binding = crate::delegation::Binding::new(origin, id, &l.session_id, &device, &ctx.home, &l.launch_id)?;
                    if binding.send_pending(token).await? { return Ok(None); }
                    let prompt = if id.starts_with("sdg_") {
                        let host = approved.as_ref().filter(|r|crate::cave_capabilities::qualification(r).is_some_and(|h|h.delegation))
                            .ok_or("本机受管 Codex 发行缺少委派资格")?;
                        if !private_stdin || !onex_core::lntn::is_initialized() { return Err("本人委派需要初始化灵通和支持私有输入的 CLI"); }
                        if ctx.running.lock().unwrap().values().any(|run| run.session_id == l.session_id) {
                            return Err("这项本人委派已在运行");
                        }
                        let dir = onex_core::directory::Directory::open(Path::new(cwd)).map_err(|_|"目标目录无效或包含链接")?;
                        let ws = crate::workspace::Workspace::for_capture(dir.path(),&ipc.outbox).ok_or("目标位置不是可用工作区")?;
                        let identity = dir.identity().map_err(|_|"无法核对目录身份或洞天")?;
                        if ws.root_hash() != identity.root_hash { return Err("目标位置已变化"); }
                        let prompt = binding.self_prompt(id,&device,token,&dir,&identity,&host.id,&l.launch_id).await?;
                        l.cwd = dir.path().into();
                        checked_directory = Some(dir.identity().map_err(|_|"目标目录绑定后发生变化")?);
                        prompt
                    } else {
                        l.cwd = l.cwd.canonicalize().map_err(|_| "无法核验委派工作目录")?;
                        // Every directory is a workspace, cave or not: without
                        // a root hash the server cannot attribute the usage the
                        // delegation is about to produce (contract §2.6).
                        let workspace = crate::workspace::Workspace::for_capture(&l.cwd, &ipc.outbox);
                        binding.prompt(id, &device, token, workspace.as_ref().map(|w| w.root_hash())).await?
                    };
                    let output = binding.prepare_output()?;
                    let argument = match prompt {
                        crate::delegation::Prompt::Task(text) => text,
                        crate::delegation::Prompt::Cave(text) if private_stdin => {
                            delegation_stdin = Some(text);
                            "-".into()
                        }
                        crate::delegation::Prompt::Cave(_) => return Err("洞天委派需要支持私有输入的新版 CLI"),
                    };
                    l.args.extend(["exec".into(), "--output-last-message".into(), output, "--".into(), argument]);
                    Ok(Some(binding))
                }.await;
                match setup {
                    Ok(Some(binding)) => Some(binding),
                    Ok(None) => {
                        let _ = crate::launch::finish(&ctx.home, &l.launch_id);
                        return json!({"ok":true, "delegation_result":true});
                    }
                    Err(error) => {
                        let _ = crate::launch::finish(&ctx.home, &l.launch_id);
                        return err("delegation_denied", error);
                    }
                }
            } else { None };
            let history_lease = if agent == "codex" && delegation.is_none() {
                match crate::codex_launch::restore_history(&l, &ctx.home) {
                    Ok(lease) => Some(lease),
                    Err(error) => {
                        let _ = crate::launch::finish(&ctx.home, &l.launch_id);
                        warn!(agent, %error, "could not restore the native conversation directory");
                        return err("history_unavailable", "无法读取受管 Agent 的本机会话");
                    }
                }
            } else {
                None
            };
            let pool = ipc.state.pool_launch_config();
            let cfg = ipc.state.config.read().unwrap();
            let cfg = pool.as_ref().unwrap_or(&cfg);
            let release_unchanged = if let Some(release) = &approved {
                cfg.agents.contains(release)
            } else {
                !cfg.requires_managed_launch()
            };
            if cfg.policy_blocked
                || !release_unchanged
                || !tools_current(&cfg)
                || protocol.select_config_route(&cfg, &model).is_none()
            {
                let _ = crate::launch::finish(&ctx.home, &l.launch_id);
                return err("agent_not_allowed", "启动策略已变化，请重试");
            }
            info!(launch_id = %l.launch_id, session_id = %l.session_id, program, agent_version, model = %model, cwd, "agent launch prepared");
            let s = crate::capture::Session {
                session_id: l.session_id.clone(),
                config_dir: l.config_dir.clone(),
                agent_version: agent_version.map(str::to_owned),
                model: model.clone(),
                cwd: l.cwd.clone(),
            };
            let stop = CancellationToken::new();
            let code = Arc::new(std::sync::Mutex::new(None));
            let native = match agent {
                "codex" => Some(crate::native_capture::Agent::Codex),
                "kimi-code" => Some(crate::native_capture::Agent::Kimi),
                _ => None,
            };
            let (native, first_native_session) = native
                .map(|agent| {
                    let (sender, receiver) = tokio::sync::watch::channel(None);
                    ((agent, sender), receiver)
                })
                .unzip();
            ipc.state.launch_tokens.write().unwrap().insert(
                local_token.clone(),
                crate::state::LaunchBinding {
                    approved_model: (pool.is_some() || delegation.is_some()).then(|| model.clone()),
                    delegation,
                    session_id: l.session_id.clone(),
                    agent: agent.into(),
                    release_id: approved.as_ref().map(|release| release.id.clone()),
                    first_native_session,
                },
            );
            let capture = if let Some((native, first_session)) = native {
                let capture = crate::native_capture::LaunchCapture::new(
                    s,
                    ipc.state.clone(),
                    ipc.outbox.clone(),
                    local_token.clone(),
                    first_session,
                );
                if matches!(native, crate::native_capture::Agent::Kimi) {
                    ipc.state
                        .kimi_history
                        .write()
                        .unwrap()
                        .insert(local_token.clone(), Arc::new(capture.kimi_history(&ctx.home)));
                } else {
                    ipc.state
                        .codex_history
                        .write()
                        .unwrap()
                        .insert(local_token.clone(), Arc::new(capture.codex_history()));
                }
                tokio::spawn(capture.run(native, stop.clone(), code.clone(), history_lease))
            } else {
                let history = Arc::new(crate::capture::ClaudeHistory::new(s.clone(), ipc.outbox.clone()));
                ipc.state.claude_history.write().unwrap().insert(local_token.clone(), history.clone());
                tokio::spawn(crate::capture::Capture::new(s, ipc.outbox.clone()).run(
                    stop.clone(),
                    code.clone(),
                    history,
                ))
            };
            ctx.running.lock().unwrap().insert(
                l.launch_id.clone(),
                Running {
                    agent: agent.to_owned(),
                    stop,
                    code,
                    capture: Some(capture),
                    session_id: l.session_id.clone(),
                    token: local_token,
                    search,
                    progress,
                },
            );
            *ipc.state.active_session.write().unwrap() = Some(l.session_id.clone());
            let mut response = json!({"ok": true, "launch_id": l.launch_id, "session_id": l.session_id, "program": l.program,
                "args": l.args, "env": l.env, "cwd": l.cwd, "model": model, "run_dir": l.run_dir});
            if let Some(directory) = checked_directory { response["directory_identity"] = json!(directory); }
            if let Some(text) = delegation_stdin { response["delegation_stdin"] = text.into(); }
            response
        }
        Err(e) => err("invalid", &format!("无法准备启动：{e:#}")),
    }
}

pub(crate) fn deepseek_model_choices(config: &crate::state::ConfigSnapshot) -> Vec<DeepSeekModel> {
    let mut names = HashSet::new();
    let now = crate::outbox::now_ms();
    let policy_max_output = config.policy.as_ref().and_then(|policy| policy.runtime.max_output);
    config
        .routes
        .iter()
        .filter_map(|route| {
            if !matches!(route.protocol.as_str(), "openai_chat" | "anthropic") {
                return None;
            }
            let name = match route.model.strip_suffix('*') {
                Some(prefix) => route.upstream_model.as_deref().filter(|name| name.starts_with(prefix))?,
                None => &route.model,
            };
            if !names.insert(name) {
                return None;
            }
            [AgentProtocol::Chat, AgentProtocol::Messages].into_iter().find_map(|api| {
                let route = api.select_agent_route(config, name, Some("deepseek-desktop"))?;
                crate::pricing::pick_rate(&config.rates, &route.model_id, now)?;
                let mut model = DeepSeekModel::new(
                    name.to_owned(),
                    api,
                    crate::desktop_sessions::accepts_images(route),
                    config.model_limits.get(&route.model_id),
                    policy_max_output,
                );
                model.maker_id.clone_from(&route.maker_id);
                Some(model)
            })
        })
        .collect()
}

async fn start_desktop(
    ipc: &Ipc,
    ctx: &LaunchCtx,
    request: crate::desktop_launch::Request<'_>,
    release: &onex_core::ws::AgentRelease,
    engine_archive: Option<(&Path, crate::desktop_bundle::RuntimeBundle)>,
    tool_releases: &[onex_core::ws::ToolRelease],
) -> Value {
    use std::process::Stdio;

    let crate::desktop_launch::Prepared { launch, workspace, runtime, claude_profile } =
        match crate::desktop_launch::prepare(&request, &release.sha256, engine_archive) {
            Ok(ready) => ready,
            Err(error) => {
                warn!(agent = request.agent, %error, "desktop profile rejected");
                return err("invalid", "无法准备私有桌面应用配置");
            }
        };
    {
        let pool = ipc.state.pool_launch_config();
        let config = ipc.state.config.read().unwrap();
        let config = pool.as_ref().unwrap_or(&config);
        let (os, arch) = (onex_core::ipc::os_name(), onex_core::ipc::arch_name());
        if config.policy_blocked
            || config.balance_stopped()
            || !config.agents.contains(release)
            || !crate::tools::select(&config.tools, request.agent, os, arch).into_iter().eq(tool_releases.iter())
        {
            let _ = crate::launch::finish(&ctx.home, &launch.launch_id);
            return err("agent_not_allowed", "桌面 Agent 或受管工具授权已变化，请重试");
        }
    }
    #[cfg(windows)]
    let (job, mut protocol) = {
        use crate::{windows_desktop_job::DesktopJob, windows_dsh_protocol::{Protocol, ProtocolGuard}};

        let isolation = || -> anyhow::Result<_> {
            let job = DesktopJob::new()?;
            let protocol = match request.agent {
                "deepseek-desktop" => Some(Protocol::DeepSeek),
                "workbuddy" => Some(Protocol::WorkBuddy),
                _ => None,
            }
            .map(|protocol| ProtocolGuard::acquire(protocol, &launch.program))
            .transpose()?;
            Ok((job, protocol))
        };
        match isolation() {
            Ok((job, protocol)) => (job, protocol),
            Err(error) => {
                let _ = crate::launch::finish(&ctx.home, &launch.launch_id);
                warn!(%error, "could not prepare Windows desktop launch isolation");
                return err("conflict", "无法准备原厂桌面窗口的进程隔离");
            }
        }
    };
    let workbuddy_capture = if request.agent == "workbuddy" {
        match crate::workbuddy_capture::Capture::new(
            &launch.config_dir,
            &launch.cwd,
            request.owner,
            &release.version,
            request.model,
            request.token,
            ipc.outbox.clone(),
        ) {
            Ok(capture) => Some(Arc::new(capture)),
            Err(error) => {
                let _ = crate::launch::finish(&ctx.home, &launch.launch_id);
                warn!(%error,"private native transcript index unavailable");
                return err("invalid", "无法打开受管会话记录");
            }
        }
    } else {
        None
    };
    if let Some(bearer) = request.model_bearer
        && !ipc.state.workbuddy_turns.start(
            request.token, bearer, request.owner, &release.id, request.model,
            crate::workbuddy_turns::ModelBinding::desktop(&release.sha256),
        )
    {
        let _ = crate::launch::finish(&ctx.home, &launch.launch_id);
        return err("conflict", "桌面会话凭据已被占用，请重试");
    }
    if request.agent == "workbuddy" {
        ipc.state.workbuddy_turns.set_choices(request.token, request.model_choices);
    }
    ipc.state.desktop_sessions.start(
        request.token.to_owned(),
        request.owner.to_owned(),
        request.agent.to_owned(),
        release.version.clone(),
        release.id.clone(),
        request.model.to_owned(),
        workspace,
        ipc.outbox.clone(),
    );
    if request.agent == "deepseek-desktop" {
        ipc.state.desktop_sessions.set_deepseek_models(request.token, request.deepseek_models);
    }
    let claude = claude_profile.is_some();
    if let Some(capture) = &workbuddy_capture {
        ipc.state.desktop_sessions.attach_workbuddy_capture(request.token, capture.clone());
    }
    if let Some(profile) = claude_profile {
        ipc.state.desktop_sessions.register_claude_window(request.token, profile);
    }
    let mut command = tokio::process::Command::new(&launch.program);
    command
        .args(&launch.args)
        .current_dir(&launch.cwd)
        .env_clear()
        .envs(&launch.env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(target_os = "macos")]
    let manage_process_group = request.agent == "deepseek-desktop";
    #[cfg(target_os = "macos")]
    if manage_process_group {
        command.process_group(0);
    }
    let spawned: std::io::Result<_> = async {
        let child = command.spawn()?;
        #[cfg(windows)]
        if let Err(error) = job.attach(&child) {
            let mut child = child;
            let _ = child.kill().await;
            return Err(error);
        }
        Ok(child)
    }
    .await;
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
            ipc.state.desktop_sessions.stop(request.token);
            ipc.state.workbuddy_turns.stop(request.token);
            let _ = crate::launch::finish(&ctx.home, &launch.launch_id);
            warn!(agent = request.agent, %error, "desktop process did not start");
            return err("invalid", "原厂桌面应用启动失败");
        }
    };
    let stop = ipc.shutdown.child_token();
    let token = request.token.to_owned();
    let id = launch.launch_id.clone();
    let running = ctx.running.clone();
    running.lock().unwrap().insert(
        id.clone(),
        Running {
            agent: request.agent.to_owned(),
            stop: stop.clone(),
            code: Default::default(),
            capture: None,
            session_id: launch.session_id,
            token: token.clone(),
            search: None,
            progress: None,
        },
    );
    let state = ipc.state.clone();
    let home = ctx.home.clone();
    let launch_id = id.clone();
    let capture = (claude || request.agent == "codex-desktop").then(|| crate::capture::Session {
        session_id: String::new(),
        config_dir: launch.config_dir,
        agent_version: Some(release.version.clone()),
        model: request.model.to_owned(),
        cwd: launch.cwd,
    });
    let outbox = ipc.outbox.clone();
    let device = request.owner.to_owned();
    let supervisor = tokio::spawn(async move {
        let capture_stop = CancellationToken::new();
        let capture = if let Some(workbuddy) = workbuddy_capture {
            Some(tokio::spawn(workbuddy.run(capture_stop.clone())))
        } else {
            capture.map(|session| {
                if claude {
                    tokio::spawn(crate::native_capture::capture_claude_desktop(
                        session,
                        token.clone(),
                        state.clone(),
                        outbox.clone(),
                        capture_stop.clone(),
                    ))
                } else {
                    tokio::spawn(crate::native_capture::capture_codex_desktop(
                        session,
                        device,
                        outbox.clone(),
                        capture_stop.clone(),
                    ))
                }
            })
        };
        #[cfg(not(target_os = "macos"))]
        let manage_process_group = false;
        if manage_process_group {
            #[cfg(target_os = "macos")]
            if let Err(error) = crate::macos_desktop_job::wait(&mut child, &stop).await {
                warn!(%error, "macOS DeepSeek process group cleanup did not finish");
                let _ = child.kill().await;
            }
        } else {
            tokio::select! {
                _ = child.wait() => {}
                _ = stop.cancelled() => { let _ = child.kill().await; }
            }
        }
        #[cfg(windows)]
        {
            if let Err(error) = job.stop().await {
                warn!(%error, "Windows desktop child process cleanup did not finish");
            }
            if let Some(protocol) = protocol.as_mut()
                && let Err(error) = protocol.restore()
            {
                warn!(%error, "could not restore the original desktop protocol association");
            }
        }
        let exited_at = crate::outbox::now_ms();
        capture_stop.cancel();
        if let Some(capture) = capture {
            let _ = capture.await;
        }
        state.desktop_sessions.stop(&token);
        state.workbuddy_turns.stop(&token);
        let owner = crate::outbox::desktop_launch_key(&token);
        if let Err(error) = outbox.close_desktop_sessions(Some(&owner), Some(exited_at)) {
            warn!(%error, "could not persist desktop session endings");
        }
        drop(runtime);
        let _ = crate::launch::finish(&home, &id);
        running.lock().unwrap().remove(&id);
        info!(launch_id = %id, "desktop process exited");
    });
    let mut tasks = ctx.desktop_tasks.lock().unwrap();
    tasks.retain(|task| !task.is_finished());
    tasks.push(supervisor);
    json!({"ok":true, "launch_id":launch_id, "desktop":true})
}

fn status(ipc: &Ipc) -> Status {
    let conn = ipc.state.conn.lock().unwrap().clone();
    let up = ipc.state.upstream.lock().unwrap().clone();
    let entry = |e: Option<(String, String, i64)>| {
        e.map(|(outcome, request_id, at)| json!({"outcome": outcome, "request_id": request_id, "at": format_ms(at)}))
    };
    let logged_in = ipc.state.token.borrow().is_some();
    let (agent_cache, config_revision, capability_contract, releases, tools, policy, notices, policy_blocked) = {
        let pool = ipc.state.pool_launch_config();
        let config = ipc.state.config.read().unwrap();
        let config = pool.as_ref().unwrap_or(&config);
        (
            config.agent_cache,
            config.revision,
            config.capability_contract,
            config.agents.clone(),
            config.tools.clone(),
            config.policy.as_ref().map(|policy| policy.summary.clone()),
            config.policy.as_ref().map(|policy| policy.notices.clone()).unwrap_or_default(),
            config.policy_blocked,
        )
    };
    let managed_agents = ipc
        .launch
        .as_ref()
        .map(|ctx| {
            let (os, arch) = (onex_core::ipc::os_name(), onex_core::ipc::arch_name());
            let preparing = ctx.preparing.lock().unwrap().clone();
            let running = ctx.running.lock().unwrap();
            let download_failed = ctx.download_failed.lock().unwrap();
            LAUNCHABLE_AGENTS
                .iter()
                .filter_map(|&agent| {
                    let release = crate::managed_runtime::select(&releases, agent, os, arch).ok()?;
                    let root = ctx.home.join("agents").join(agent);
                    let pending = crate::agent_install::pending(&root, release);
                    let active = pending.then(|| crate::managed_runtime::installed_authorized(&ctx.home, &releases, release)).flatten();
                    let update = pending && active.is_none_or(|current| current.sha256 != release.sha256);
                    let installed = active.filter(|current| current.sha256 != release.sha256);
                    let is_cached = !update && crate::managed_runtime::cache_ready(&ctx.home, release);
                    let preparation = preparing
                        .for_agent(agent)
                        .filter(|state| state.release_id.as_deref().is_none_or(|id| id == release.id));
                    let progress = preparation.and_then(|state| state.progress);
                    let instance_count = running.values().filter(|launch| launch.agent == agent).count();
                    let stage = if policy_blocked {
                        "policy_pending"
                    } else if let Some(progress) = progress {
                        if progress.verifying { "verifying" } else { "downloading" }
                    } else if preparation.is_some() {
                        "preparing"
                    } else if running.values().any(|l| {
                        l.agent == agent
                            && crate::desktop_bundle::Bundle::manages(agent)
                            && !ipc.state.desktop_sessions.is_ready(&l.token)
                    }) {
                        "starting"
                    } else if instance_count > 0 && update {
                        "update_after_exit"
                    } else if instance_count > 0 {
                        "running"
                    } else if download_failed.get(agent) == Some(&release.id) && !is_cached {
                        "download_failed"
                    } else if update && installed.is_some() {
                        "update_available"
                    } else if update {
                        "update_required"
                    } else if is_cached {
                        "cached"
                    } else {
                        "available"
                    };
                    Some(ManagedAgent {
                        id: agent.into(),
                        version: release.version.clone(),
                        installed_version: installed.map(|r| r.version.clone()),
                        status: stage.into(),
                        instance_count,
                        progress,
                        cave_capabilities: if logged_in && !policy_blocked && ipc.server_url.is_some()
                            && (!update || installed.is_some())
                            && (!agent_cache || crate::managed_runtime::is_server_artifact(installed.unwrap_or(release))) {
                            crate::cave_capabilities::for_host(installed.unwrap_or(release), &tools)
                        } else {
                            None
                        },
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Status {
        lntn_enabled: logged_in && !policy_blocked
            && policy.as_ref().is_some_and(|p| p.lntn_granted == Some(true))
            && onex_core::lntn::is_initialized(),
        agent_cache,
        ws_last_error: conn.last_error.as_ref().map(|(r, _)| r.clone()),
        ws_last_error_at: conn.last_error.as_ref().map(|(_, at)| format_ms(*at)),
        lease: ipc.state.lease.status(),
        upstream: json!({
            "inflight": up.inflight,
            "completed": up.completed,
            "last": entry(up.last),
            "last_error": entry(up.last_error),
        }),
        version: crate::BUILD_VERSION.into(),
        logged_in,
        ws: conn.phase.as_str().into(),
        device_id: conn.device_id.or_else(|| ipc.state.expected_device_id.read().unwrap().clone()),
        config_revision,
        capability_contract,
        policy,
        policy_blocked,
        notices,
        local_usage: up.local_usage,
        outbox_last_seq: ipc.outbox.last_seq(),
        outbox_ack_seq: ipc.outbox.ack_seq().unwrap_or(0),
        router_addr: ipc.router_addr.clone(),
        managed_agents,
    }
}

fn ok(s: Status) -> Value {
    let mut v = serde_json::to_value(s).unwrap();
    v.as_object_mut().unwrap().insert("ok".into(), true.into());
    v
}

pub(crate) fn err(code: &str, message: &str) -> Value {
    json!({"ok": false, "error": ErrorBody { code: code.into(), message: message.into(), detail: None }})
}

async fn write_line(w: &mut (impl AsyncWriteExt + Unpin), v: &Value) -> Result<()> {
    let mut s = v.to_string();
    s.push('\n');
    w.write_all(s.as_bytes()).await?;
    Ok(())
}

#[cfg(test)]
mod issue_tests {
    use super::*;
    use axum::{
        Json,
        extract::Query,
        http::{HeaderMap, StatusCode},
        routing::{get, post},
    };

    #[tokio::test]
    async fn feedback_bypasses_proxy_and_reports_http_status() {
        // Use a child process so changing proxy settings cannot affect other tests.
        if std::env::var_os("ONEX_TEST_ISSUE_PROXY_CHILD").is_none() {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let proxy = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                let app = axum::Router::new().fallback(|| async { StatusCode::BAD_GATEWAY });
                axum::serve(listener, app).await.unwrap();
            });
            let child = tokio::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "ipc::issue_tests::feedback_bypasses_proxy_and_reports_http_status"])
                .env("ONEX_TEST_ISSUE_PROXY_CHILD", "1")
                .env("HTTP_PROXY", &proxy)
                .env("http_proxy", &proxy)
                .env_remove("no_proxy")
                // Avoid inheriting Windows proxy exclusions for the loopback fixture.
                .env("NO_PROXY", "proxy-fixture.invalid")
                .kill_on_drop(true)
                .output();
            let output = tokio::time::timeout(std::time::Duration::from_secs(15), child).await.unwrap().unwrap();
            server.abort();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(output.status.success() && stdout.contains("1 passed"), "{stdout}");
            return;
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let http = axum::Router::new()
            .route("/v1/edge/issues", post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert_eq!(headers["authorization"], "Bearer test-device");
                if body["text"] == "accepted" {
                    (StatusCode::CREATED, Json(json!({"id":"iss_test"})))
                } else {
                    (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":"SECRET_RAW_RESPONSE"})))
                }
            }))
            .route("/v1/edge/issues/iss_test", get(|headers: HeaderMap, Query(values): Query<std::collections::HashMap<String, String>>| async move {
                assert_eq!(headers["authorization"], "Bearer test-device");
                assert_eq!(values.get("before_revision").map(String::as_str), Some("10"));
                Json(json!({"id": "iss_test", "activities": []}))
            }))
            .route("/v1/edge/issues/iss_test/activities", post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert_eq!(headers["authorization"], "Bearer test-device");
                assert_eq!(headers["idempotency-key"], "comment-fixture");
                assert_eq!(body, json!({"text": "fixture", "revision": 2}));
                StatusCode::CONFLICT
            }));
        let server = tokio::spawn(async move {
            axum::serve(listener, http).await.unwrap();
        });
        let default_client = reqwest::Client::new();
        assert_eq!(
            default_client.get(format!("{origin}/v1/edge/issues")).send().await.unwrap().status(),
            StatusCode::BAD_GATEWAY,
        );
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(State::default());
        *state.expected_device_id.write().unwrap() = Some("dev_test".into());
        state.token.send_replace(Some("test-device".into()));
        let ipc = Ipc {
            state,
            outbox: Arc::new(Outbox::open(&dir.path().join("outbox.sqlite")).unwrap()),
            router_addr: None,
            server_url: Some(origin),
            launch: None,
            credentials: None,
            identity_transition: Default::default(),
            shutdown: CancellationToken::new(),
        };
        let success = issue_request(&ipc, "dev_test", IssueRequest::Submit(json!({"text":"accepted"}))).await;
        assert_eq!(success, json!({"ok":true,"issues":{"id":"iss_test"}}));
        let failure = issue_request(&ipc, "dev_test", IssueRequest::Submit(json!({"text":"SECRET_FEEDBACK"}))).await;
        assert_eq!(failure["error"]["code"], "upstream_error");
        assert_eq!(
            failure["error"]["detail"],
            json!({"reason_code":"issue_http_status","stage":"response","http_status":503})
        );
        assert!(!failure.to_string().contains("SECRET"));
        let detail = issue_request(&ipc, "dev_test", IssueRequest::Detail { id: "iss_test".into(), before_revision: Some(10) }).await;
        assert_eq!(detail, json!({"ok":true,"issues":{"id":"iss_test","activities":[]}}));
        let comment = issue_request(&ipc, "dev_test", IssueRequest::Comment {
            id: "iss_test".into(), body: json!({"text":"fixture","revision":2}), request_id: "comment-fixture".into(),
        }).await;
        assert_eq!(comment["error"]["code"], "conflict");
        server.abort();
    }
}

#[cfg(test)]
mod upgrade_tests {
    use super::*;

    #[tokio::test]
    async fn upgrade_shutdown_keeps_live_agents_and_waits_for_idle() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("onexd.sock");
        let shutdown = CancellationToken::new();
        let home = dir.path().join("devices").join("a".repeat(32));
        std::fs::create_dir_all(&home).unwrap();
        let launch = LaunchCtx::new(home.clone(), reqwest::Client::new());
        let service = Arc::new(Ipc {
            state: Arc::new(State::default()),
            outbox: Arc::new(Outbox::open(&dir.path().join("outbox.sqlite")).unwrap()),
            router_addr: None,
            server_url: None,
            launch: Some(launch),
            credentials: None,
            identity_transition: Default::default(),
            shutdown: shutdown.clone(),
        });
        let ctx = service.launch.as_ref().unwrap();
        let listener = bind(&socket).await.unwrap();
        let daemon = tokio::spawn(serve(listener, socket.clone(), service.clone()));
        let request = || onex_core::daemon::exchange(&socket, &Request::ShutdownWhenIdle { expected_pid: None });
        let wrong_pid = Request::ShutdownWhenIdle { expected_pid: Some(0) };
        assert_eq!(onex_core::daemon::exchange(&socket, &wrong_pid).await.unwrap()["error"]["code"], "conflict");
        #[cfg(target_os = "macos")]
        assert_eq!(
            onex_core::daemon::macos_shutdown_when_idle(&socket, 0).await.unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );
        #[cfg(target_os = "macos")]
        assert_eq!(
            onex_core::daemon::macos_shutdown(&socket, 0).await.unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );
        assert!(!shutdown.is_cancelled());

        for agent in ["claude-code", "deepseek-desktop"] {
            let stop = shutdown.child_token();
            ctx.running.lock().unwrap().insert(
                agent.into(),
                Running {
                    agent: agent.into(),
                    stop: stop.clone(),
                    code: Default::default(),
                    capture: None,
                    session_id: format!("session-{agent}"),
                    token: format!("token-{agent}"),
                    search: None,
                    progress: None,
                },
            );
            assert_eq!(request().await.unwrap()["error"]["code"], "agents_running");
            assert!(!stop.is_cancelled());
            assert!(ctx.running.lock().unwrap().remove(agent).is_some());
        }

        let run = home.join("run").join(crate::id::new("lch"));
        std::fs::create_dir_all(&run).unwrap();
        let previous_cli = onex_core::run_lock::claim(&run).unwrap();
        assert_eq!(request().await.unwrap()["error"]["code"], "agents_running");
        drop(previous_cli);

        {
            let download = ctx.try_prepare(PreparationKind::Download, "codex").unwrap();
            let _launch = ctx.try_prepare(PreparationKind::Launch, "claude-code").unwrap();
            assert_eq!(request().await.unwrap()["error"]["code"], "agents_running");
            assert!(ctx.try_prepare(PreparationKind::Launch, "kimi-code").is_none());
            assert!(ctx.try_prepare(PreparationKind::Download, "claude-code").is_none());
            drop(download);
            assert_eq!(request().await.unwrap()["error"]["code"], "agents_running");
        }
        let finishing = CancellationToken::new();
        ctx.desktop_tasks.lock().unwrap().push(tokio::spawn(finishing.clone().cancelled_owned()));
        assert_eq!(request().await.unwrap()["error"]["code"], "agents_running");
        finishing.cancel();
        let capture = ctx.desktop_tasks.lock().unwrap().pop().unwrap();
        capture.await.unwrap();

        service
            .state
            .lease
            .grant(&onex_core::ws::Lease {
                id: "lease-message".into(),
                re: None,
                lease_id: "lease-in-flight".into(),
                expires_at: format_ms(crate::outbox::now_ms() + 180_000),
                budget_milli: 100,
                model_budgets: Default::default(),
                commerce_plan_id: None,
                seq: 1,
            })
            .unwrap();
        let ticket = service.state.lease.admit(0).unwrap();
        assert_eq!(request().await.unwrap()["error"]["code"], "agents_running");
        drop(ticket);

        service.state.upstream.lock().unwrap().inflight = 1;
        assert_eq!(request().await.unwrap()["error"]["code"], "agents_running");
        service.state.upstream.lock().unwrap().inflight = 0;

        #[cfg(target_os = "macos")]
        {
            let bundle = home.join("agents/deepseek-desktop/releases/test/DeepSeek Harness.app/Contents/MacOS");
            std::fs::create_dir_all(&bundle).unwrap();
            let executable = bundle.join("DeepSeek Harness");
            std::fs::copy("/bin/sleep", &executable).unwrap();
            let mut backend = tokio::process::Command::new(&executable).arg("60").kill_on_drop(true).spawn().unwrap();
            assert_eq!(request().await.unwrap()["error"]["code"], "agents_running");
            assert!(!shutdown.is_cancelled());
            assert!(backend.try_wait().unwrap().is_none());
            backend.kill().await.unwrap();
        }

        #[cfg(target_os = "macos")]
        let acknowledgement = onex_core::daemon::macos_shutdown_when_idle(&socket, std::process::id()).await.unwrap();
        #[cfg(not(target_os = "macos"))]
        let acknowledgement = request().await.unwrap();
        assert_eq!(acknowledgement["ok"], true);
        assert!(ctx.try_prepare(PreparationKind::Download, "codex").is_none());
        assert!(ctx.try_prepare(PreparationKind::Launch, "claude-code").is_none());
        daemon.await.unwrap();
        assert!(shutdown.is_cancelled());
    }
}

#[cfg(test)]
mod hosted_search_tests {
    use super::*;
    use axum::{
        Json,
        http::{HeaderMap, StatusCode},
        response::IntoResponse,
        routing::post,
    };
    use onex_core::ws::SearchTool;

    #[tokio::test]
    async fn stdio_search_uses_the_bound_session_and_replays_a_receipt() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let calls = seen.clone();
        let http = axum::Router::new().route("/v1/edge/tool-search/tool_01M7YV31G92NTSZM04NQKFV5Z7",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let calls = calls.clone();
                async move {
                    assert_eq!(headers["authorization"], "Bearer device-only");
                    let key = headers["idempotency-key"].to_str().unwrap().to_owned();
                    let mut calls = calls.lock().unwrap();
                    calls.push((key, body));
                    let receipt = json!({"call_id":calls[0].0,"status":"charged","ledger_id":"ledger-search"});
                    match calls.len() {
                        1 => (StatusCode::NOT_FOUND, Json(json!({"error":{"detail":{"reason":"session_not_registered"}}}))).into_response(),
                        2 => Json(json!({"receipt":receipt,"results":[{"url":"https://example.test","title":"Sample","snippet":"OK"}]})).into_response(),
                        _ => Json(json!({"receipt":receipt})).into_response(),
                    }
                }
            }));
        let server = tokio::spawn(async move {
            axum::serve(listener, http).await.unwrap();
        });
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("onexd.sock");
        let state = Arc::new(State::default());
        state.token.send_replace(Some("device-only".into()));
        let release = "tool_01M7YV31G92NTSZM04NQKFV5Z7";
        state.config.write().unwrap().policy = Some(crate::state::AppliedPolicy {
            summary: serde_json::from_value(
                json!({"abi":2,"tenant_id":"ten_test","user_id":"usr_test","device_id":"dev_test",
                "platform_revision":1,"policy_revision":1,"groups":[],"display":[]}),
            )
            .unwrap(),
            notices: vec![],
            balance: None,
            runtime: Default::default(),
            commerce_plan_id: Some("plan".into()),
            search_tools: vec![SearchTool {
                id: release.into(),
                name: "search".into(),
                agents: vec!["claude-code".into()],
            }],
            keys: HashMap::new(),
        });
        state.launch_tokens.write().unwrap().insert(
            "model-only".into(),
            crate::state::LaunchBinding {
                delegation: None,
                session_id: "native-one".into(),
                agent: "claude-code".into(),
                release_id: None,
                approved_model: None,
                first_native_session: None,
            },
        );
        let ctx = LaunchCtx::new(
            dir.path().into(),
            reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap(),
        );
        ctx.running.lock().unwrap().insert(
            "test-launch".into(),
            Running {
                agent: "claude-code".into(),
                stop: CancellationToken::new(),
                code: Default::default(),
                capture: None,
                session_id: "native-one".into(),
                token: "model-only".into(),
                search: Some(SearchAccess {
                    capability: "search-only".into(),
                    releases: vec![release.into()],
                    sessions: HashMap::new(),
                }),
                progress: None,
            },
        );
        let shutdown = CancellationToken::new();
        let service = Arc::new(Ipc {
            state: state.clone(),
            outbox: Arc::new(Outbox::open(&dir.path().join("outbox.sqlite")).unwrap()),
            router_addr: None,
            server_url: Some(origin),
            launch: Some(ctx),
            credentials: None,
            identity_transition: Default::default(),
            shutdown: shutdown.clone(),
        });
        let wrong = hosted_search(&service, "test-launch", "model-only", release, "public", 3, &"0".repeat(64)).await;
        assert_eq!(wrong["error"]["code"], "forbidden");
        let ipc_listener = bind(&socket).await.unwrap();
        let daemon = tokio::spawn(serve(ipc_listener, socket.clone(), service));
        let (agent, stdio) = tokio::io::duplex(4096);
        let child = tokio::spawn(async move {
            let (reader, writer) = tokio::io::split(stdio);
            let config = crate::hosted_search::McpConfig {
                socket,
                launch_id: "test-launch".into(),
                capability: "search-only".into(),
                release_id: release.into(),
                name: "approved".into(),
                mode: crate::hosted_search::McpMode::Search,
                work: false,
                session: false,
            };
            crate::hosted_search::serve_stdio(&config, BufReader::new(reader), writer).await.unwrap();
        });
        let (reader, mut writer) = tokio::io::split(agent);
        let mut reader = BufReader::new(reader);
        async fn rpc(
            reader: &mut (impl tokio::io::AsyncBufRead + Unpin),
            writer: &mut (impl tokio::io::AsyncWrite + Unpin),
            id: usize,
            method: &str,
            params: Value,
        ) -> Value {
            let request = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
            writer.write_all(format!("{request}\n").as_bytes()).await.unwrap();
            let mut line = String::new();
            tokio::time::timeout(std::time::Duration::from_secs(5), reader.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            serde_json::from_str(&line).unwrap()
        }
        assert_eq!(
            rpc(&mut reader, &mut writer, 0, "initialize", json!({"protocolVersion":"2024-11-05"})).await["result"]["protocolVersion"],
            "2024-11-05"
        );
        assert_eq!(
            rpc(&mut reader, &mut writer, 1, "tools/list", json!({})).await["result"]["tools"][0]["name"],
            "search"
        );
        let params = json!({"name":"search","arguments":{"query":"public","limit":3}});
        let result = rpc(&mut reader, &mut writer, 2, "tools/call", params.clone()).await;
        assert!(result["result"]["content"][0]["text"].as_str().unwrap().contains("https://example.test"));

        // A replay keeps its original identity even after the native session binding advances.
        state.launch_tokens.write().unwrap().get_mut("model-only").unwrap().session_id = "native-two".into();
        let replay = rpc(&mut reader, &mut writer, 2, "tools/call", params.clone()).await;
        let receipt: Value = serde_json::from_str(replay["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(receipt["receipt"]["ledger_id"], "ledger-search");
        assert!(receipt.get("results").is_none());
        state.config.write().unwrap().policy.as_mut().unwrap().search_tools.clear();
        let revoked = rpc(&mut reader, &mut writer, 3, "tools/call", params).await;
        assert_eq!(revoked["result"]["isError"], true);
        let calls = seen.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert!(calls.windows(2).all(|pair| pair[0] == pair[1]));
        assert_eq!(calls[0].1, json!({"session_id":"native-one","query":"public","limit":3}));
        server.abort();
        shutdown.cancel();
        child.abort();
        daemon.await.unwrap();
    }
}
