//! 本机 router：`127.0.0.1:<port>` 上的 Anthropic Messages 透传。
//!
//! 校验本机令牌 → 按 `config.routes` 选上游和单价 → 租约放行 → 换成上游密钥 → 转发；流式响应按完整 SSE 事件转发，
//! 同时从 `message_start`、`message_delta` 提取 usage，实时计价。越过租约额度、租约过期或 cutoff 时中断流，
//! 给客户端补一个 Anthropic 格式的 `error` 事件。客户端断开时丢弃上游响应（reqwest 随之关闭连接）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router as AxumRouter;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, State as AxState};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use onex_core::ws::{BalanceMode, BalanceRouting, Rate, Route, UpstreamAuth};
use serde::Deserialize;
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::sync::mpsc;
use tracing::{info, warn};
use zeroize::Zeroizing;

pub use crate::pricing::Tokens;

use crate::lease::{Block, CutoffReason, Ticket};
use crate::outbox::now_ms;
use crate::pricing::{cost_milli, estimate_tokens, format_ms, pick_rate};
use crate::sse::{Event, Splitter};
use crate::state::{ConfigSnapshot, State};
use crate::{chat, id};

/// Claude Code 带图片和长上下文时请求体可达数十 MB。
const MAX_BODY: usize = 64 * 1024 * 1024;
pub(crate) const MAX_UPSTREAM_BODY: usize = 64 * 1024 * 1024;
const MVP_LOCAL_QWEN_PROVIDER_ID: &str = "prv_mvp_local_qwen";
const COUNT_TOKENS_PATH: &str = "/v1/messages/count_tokens";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AgentProtocol {
    Messages,
    Responses,
    Chat,
}

impl AgentProtocol {
    pub(crate) fn for_agent(agent: &str) -> Option<Self> {
        match agent {
            "claude-code" | "kimi-code" | "claude-desktop" => Some(Self::Messages),
            "codex" | "codex-desktop" => Some(Self::Responses),
            "workbuddy" | "deepseek-desktop" => Some(Self::Chat),
            _ => None,
        }
    }

    fn upstream_priority(self, protocol: &str) -> Option<u8> {
        match (self, protocol) {
            (Self::Messages, "anthropic") | (Self::Responses, "openai_responses") | (Self::Chat, "openai_chat") => {
                Some(1)
            }
            (Self::Messages | Self::Responses, "openai_chat") => Some(0),
            _ => None,
        }
    }

    pub(crate) fn accepts_upstream(self, protocol: &str) -> bool {
        self.upstream_priority(protocol).is_some()
    }

    pub(crate) fn select_route<'a>(self, routes: &'a [Route], model: &str) -> Option<&'a Route> {
        select_ranked_route(routes, model, |route| self.upstream_priority(&route.protocol))
    }

    pub(crate) fn select_config_route<'a>(self, config: &'a ConfigSnapshot, model: &str) -> Option<&'a Route> {
        self.select_route(&config.routes, model)
            .or_else(|| self.fallback_route(&config.routes, model, config.policy.as_ref()?.balance.as_ref()?))
    }

    pub(crate) fn select_agent_route<'a>(
        self,
        config: &'a ConfigSnapshot,
        model: &str,
        agent: Option<&str>,
    ) -> Option<&'a Route> {
        let Some(desktop @ ("workbuddy" | "codex-desktop" | "claude-desktop" | "deepseek-desktop")) = agent else {
            return self.select_config_route(config, model);
        };
        let valid_protocol = match desktop {
            "deepseek-desktop" => matches!(self, Self::Chat | Self::Messages),
            _ => Self::for_agent(desktop) == Some(self),
        };
        if !valid_protocol || model.contains('*') || (desktop == "claude-desktop" && !crate::claude_desktop::valid_model_name(model)) {
            return None;
        }
        let selected = match desktop {
            "workbuddy" => select_workbuddy_route(&config.routes, model),
            "codex-desktop" => select_codex_desktop_route(&config.routes, model),
            "deepseek-desktop" if self == Self::Chat => {
                scoped_desktop_route(&config.routes, model, |protocol| protocol == "openai_chat")
            }
            "claude-desktop" => select_claude_desktop_route(&config.routes, model),
            _ => scoped_desktop_route(&config.routes, model, |protocol| protocol == "anthropic"),
        };
        selected.or_else(|| {
            let routing = config.policy.as_ref()?.balance.as_ref()?;
            let allowed = |protocol: &str| match desktop {
                "deepseek-desktop" => match self {
                    Self::Chat => protocol == "openai_chat",
                    Self::Messages => protocol == "anthropic",
                    Self::Responses => false,
                },
                _ => self.accepts_upstream(protocol),
            };
            if !routing.aliases.iter().any(|alias| allowed(&alias.protocol) && alias.model == model) {
                return None;
            }
            self.fallback_route(&config.routes, model, routing).filter(|route| allowed(&route.protocol))
        })
    }

    fn fallback_route<'a>(self, routes: &'a [Route], model: &str, routing: &BalanceRouting) -> Option<&'a Route> {
        if routing.mode != BalanceMode::Restricted
            || !routing.aliases.iter().any(|alias| {
                self.accepts_upstream(&alias.protocol)
                    && (alias.model == model
                        || alias.model.strip_suffix('*').is_some_and(|prefix| model.starts_with(prefix)))
            })
        {
            return None;
        }
        routes
            .iter()
            .rev()
            .filter(|route| route.upstream_model.as_ref().is_some_and(|name| !name.is_empty()))
            .filter_map(|route| Some((self.upstream_priority(&route.protocol)?, route)))
            .max_by_key(|(priority, _)| *priority)
            .map(|(_, route)| route)
    }
}

pub(crate) enum RouteSelectionError {
    NotFound,
    Incompatible(String),
    ReleaseNotAllowed,
    ModelNotAllowed,
    BalanceExhausted,
    /// 模型池隔离流程中，执行等结算联验。
    RoutePoolPending,
}

pub(crate) const ROUTE_POOL_PENDING_MESSAGE: &str = "OneX 模型池正在联验，暂不执行模型请求。";

pub(crate) struct SelectedRoute {
    pub execution: Execution,
    pub route: Route,
    pub rate: Option<Rate>,
    pub key: Option<Zeroizing<String>>,
}

pub(crate) struct Execution {
    rules: onex_core::ws::RuntimeRules,
    owner: (String, String),
    revision: i64,
    backups: Vec<(Route, Zeroizing<String>)>,
    images_required: bool,
}

fn endpoint(route: &Route, path: &str) -> String {
    let base = route.base_url.trim_end_matches('/');
    let root = base.strip_suffix("/v1").or_else(|| base.strip_suffix("/v1beta")).unwrap_or(base);
    match route.protocol.as_str() {
        "openai_chat" => chat::chat_url(base),
        "openai_responses" => format!("{root}/v1/responses"),
        _ => format!("{root}{path}"),
    }
}

fn translate_messages_to_chat(req: &Value, route: &Route, upstream_model: &str) -> Result<Bytes, String> {
    let model_name = upstream_model.rsplit('/').next().unwrap_or_default();
    let qwen_template = model_name.split_once('.').is_some_and(|(family, version)| {
        family.eq_ignore_ascii_case("qwen3")
            && version.split(['-', '_', ':']).next().and_then(|minor| minor.parse::<u32>().ok()).is_some_and(|v| v >= 5)
    });
    // Qwen3.5+ templates require a leading system message. Older templates preserve inline system messages.
    let system_messages = if qwen_template || route.provider_id == MVP_LOCAL_QWEN_PROVIDER_ID {
        chat::SystemMessages::SingleLeading
    } else {
        chat::SystemMessages::InOrder
    };
    let stream = req.get("stream").and_then(Value::as_bool).unwrap_or(false);
    let translated = chat::build_request(req, upstream_model, stream, system_messages)?;
    Ok(Bytes::from(serde_json::to_vec(&translated).unwrap()))
}

impl Execution {
    pub(crate) fn require_verified_images(&mut self) {
        self.images_required = true;
    }

    fn next_backup(&mut self) -> Option<(Route, Zeroizing<String>)> {
        while let Some((route, key)) = self.backups.pop() {
            if !self.images_required || crate::desktop_sessions::accepts_images(&route) {
                return Some((route, key));
            }
        }
        None
    }

    pub(crate) fn admit(
        &self,
        rt: &Router,
        key: &str,
        input: u64,
        req: &mut Value,
        fields: &[&str],
    ) -> Result<Option<crate::runtime_gate::Permit>, (u16, &'static str)> {
        rt.gate.admit(self.owner.clone(), &self.rules, key, input, req, fields)
    }

    pub(crate) async fn prepare(
        &mut self,
        rt: &Router,
        route: &mut Route,
        key: &mut Zeroizing<String>,
        path: &str,
    ) -> Result<(String, reqwest::Client), (StatusCode, &'static str)> {
        loop {
            if rt.state.config.read().unwrap().revision != self.revision {
                return Err((StatusCode::CONFLICT, "OneX 策略已更新，请重新请求。"));
            }
            if self.images_required && !crate::desktop_sessions::accepts_images(route) {
                return Err((StatusCode::FORBIDDEN, "当前渠道的图片输入核验已失效。"));
            }
            let url = endpoint(route, path);
            if let Ok(client) = self.client(rt, &url, route.proxy.as_deref()).await {
                if rt.state.config.read().unwrap().revision == self.revision {
                    return Ok((url, client));
                }
                continue;
            }
            if let Some((next, secret)) = self.next_backup() {
                *route = next;
                *key = secret;
                continue;
            }
            return if self.rules.public_egress == Some(false) {
                Err((StatusCode::FORBIDDEN, "合约要求私网出口，当前上游无法通过私网地址校验。"))
            } else {
                Err((StatusCode::BAD_GATEWAY, "OneX 路由的代理设置无效，请联系管理员。"))
            };
        }
    }

    pub(crate) fn clamps_output(&self) -> bool {
        self.rules.max_output.is_some() || self.rules.tokens_per_minute.is_some()
    }

    pub(crate) async fn client(&self, rt: &Router, url: &str, proxy: Option<&str>) -> Result<reqwest::Client, String> {
        if self.rules.public_egress == Some(false) {
            crate::runtime_gate::restricted_client(url).await
        } else {
            rt.client_for(url, proxy)
        }
    }
}

pub(crate) struct Outbound {
    pub client: reqwest::Client,
    pub url: String,
    pub headers: HeaderMap,
    pub body: Bytes,
}

impl Outbound {
    pub(crate) fn send(&self) -> impl Future<Output = Result<reqwest::Response, reqwest::Error>> {
        self.client.post(&self.url).headers(self.headers.clone()).body(self.body.clone()).send()
    }
}

impl Execution {
    /// Rebuild the native request with the next candidate's model and credential.
    /// The caller invokes this only for a connect error before request transmission.
    pub(crate) async fn next(
        &mut self,
        rt: &Router,
        out: &mut Outbound,
        permit: &mut Option<crate::runtime_gate::Permit>,
        path: &str,
        model: &str,
        messages_to_chat: Option<&Value>,
    ) -> Option<(String, String)> {
        while let Some((route, key)) = self.next_backup() {
            if rt.state.config.read().unwrap().revision != self.revision {
                return None;
            }
            let url = endpoint(&route, path);
            let Ok(client) = self.client(rt, &url, route.proxy.as_deref()).await else { continue };
            if rt.state.config.read().unwrap().revision != self.revision {
                return None;
            }
            if permit.as_mut().is_some_and(|permit| !permit.move_to(&key)) {
                continue;
            }
            let upstream = route.upstream_model.as_deref().unwrap_or(model);
            out.body = if let Some(req) = messages_to_chat {
                translate_messages_to_chat(req, &route, upstream).ok()?
            } else {
                let mut body: Value = serde_json::from_slice(&out.body).ok()?;
                body["model"] = Value::from(upstream);
                Bytes::from(serde_json::to_vec(&body).ok()?)
            };
            out.headers.remove(header::AUTHORIZATION);
            out.headers.remove("x-api-key");
            match route.auth {
                UpstreamAuth::XApiKey => out.headers.insert("x-api-key", header_value(&key)),
                UpstreamAuth::Bearer => {
                    out.headers.insert(header::AUTHORIZATION, header_value(&format!("Bearer {}", key.as_str())))
                }
            };
            out.url = url;
            out.client = client;
            return Some((route.provider_id, upstream.to_owned()));
        }
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// 上游正常结束（流式见到 `message_stop`，非流式 2xx）。
    Ok,
    /// 上游返回非 2xx，原样转给客户端。
    UpstreamStatus(u16),
    /// 上游连接失败或中途断开。
    UpstreamError,
    /// 客户端中途断开，已取消上游请求。
    ClientCancelled,
    /// Edge 因租约或 cutoff 中断了请求。
    Stopped(Block),
}

impl Outcome {
    pub fn as_str(&self) -> String {
        match self {
            Outcome::Ok => "ok".into(),
            Outcome::UpstreamStatus(s) => format!("upstream_{s}"),
            Outcome::UpstreamError => "upstream_error".into(),
            Outcome::ClientCancelled => "client_cancelled".into(),
            // CONTRACT-PENDING: 契约的 status 取值里没有 Edge 主动断流，这是 Edge 的提议。
            Outcome::Stopped(Block::Exhausted | Block::TooLarge { .. }) => "lease_exhausted".into(),
            Outcome::Stopped(Block::Expired | Block::NoLease) => "lease_expired".into(),
            Outcome::Stopped(Block::Cutoff(_)) => "cutoff".into(),
        }
    }
}

/// 一次请求的计量结果，写入 outbox 的 usage。
#[derive(Debug, Clone)]
pub struct UsageRecord {
    pub request_id: String,
    /// 上游的 message id（`msg_...`）
    pub message_id: Option<String>,
    pub provider_id: String,
    /// Agent 请求的模型名
    pub model: String,
    pub model_id: String,
    /// 实际发给上游的模型名
    pub upstream_model: String,
    pub tokens: Tokens,
    /// 是否拿到了最终用量。流式中途断开时只有部分数字，`complete=false`，Server 记为待结算。
    pub usage_final: bool,
    pub cost_milli: i64,
    pub lease_id: Option<String>,
    pub outcome: Outcome,
    pub stream: bool,
    pub started_at_ms: i64,
    pub duration_ms: u64,
    /// 请求开始时正在运行的受管会话（MVP 一次一个）
    pub session_id: Option<String>,
}

impl UsageRecord {
    /// outbox 里的 usage 条目，`seq` 由 outbox 填。
    pub fn to_item(&self) -> Value {
        json!({
            "request_id": self.request_id,
            "session_id": self.session_id,
            "provider_id": self.provider_id,
            "model": self.model,
            "model_id": self.model_id,
            "input_tokens": self.tokens.input,
            "output_tokens": self.tokens.output,
            "cache_read_tokens": self.tokens.cache_read,
            "cache_write_tokens": self.tokens.cache_write,
            "cost_milli": self.cost_milli,
            "at": format_ms(self.started_at_ms),
            "status": self.outcome.as_str(),
            "complete": self.usage_final,
            "lease_id": self.lease_id,
        })
    }
}

/// 一次请求的计量。预留只用于放行，不参与任何花费计算。
pub(crate) struct Meter {
    pub(crate) rate: Rate,
    pub(crate) tokens: Tokens,
    /// 从 content_block_delta 估算的输出 token
    est_output: u64,
    /// 上游报过输入侧用量（`input_tokens` 是数字）
    input_reported: bool,
    pub(crate) reservation: i64,
}

impl Meter {
    /// 预留 = max_tokens × 输出单价 + 估算输入 × 输入单价（sprint-1 范围决定）。
    pub(crate) fn new(rate: Rate, max_tokens: u64, est_input: u64) -> Self {
        let reservation = request_reservation(&rate, est_input, max_tokens);
        Self { rate, tokens: Tokens::default(), est_output: 0, input_reported: false, reservation }
    }

    pub(crate) fn observe_output_bytes(&mut self, total_bytes: usize) {
        self.est_output = estimate_tokens(total_bytes);
    }

    fn seen(&self) -> Tokens {
        Tokens { output: self.tokens.output.max(self.est_output), ..self.tokens }
    }

    /// 已见用量（含输出字节估算）的花费，越过租约额度就中断流。
    pub(crate) fn seen_cost(&self) -> i64 {
        cost_milli(&self.rate, &self.seen())
    }

    /// 结束时的用量：拿到最终用量按实际，否则按已见部分。
    pub(crate) fn final_tokens(&self, usage_final: bool) -> Tokens {
        if usage_final { self.tokens } else { self.seen() }
    }
}

fn request_reservation(rate: &Rate, input: u64, output: u64) -> i64 {
    cost_milli(rate, &Tokens { input, output, ..Default::default() })
}

/// DeepSeek sends its advertised model maximum on every turn. Fit that ceiling to the active lease
/// under the same lock that reserves funds, then send exactly that output limit to the upstream.
pub(crate) fn admit_deepseek(
    lease: &Arc<crate::lease::Ledger>,
    rate: &Rate,
    model: &str,
    input: u64,
    requested: u64,
) -> Result<(crate::lease::Ticket, u64), Block> {
    let mut output = requested;
    let ticket = lease.admit_model_with(&rate.model_id, |remaining| {
        if rate.output_milli_per_mtok != 0 {
            let available = u128::from(remaining.max(0) as u64) * 1_000_000;
            let input_cost = u128::from(input) * u128::from(rate.input_milli_per_mtok);
            let affordable = available.saturating_sub(input_cost) / u128::from(rate.output_milli_per_mtok);
            // Preserve the normal lease rejection when estimated input plus one output token cannot fit.
            output = affordable.max(1).min(u128::from(requested)) as u64;
        }
        request_reservation(rate, input, output)
    })?;
    if output < requested {
        info!(model = %model, stage = "lease", reason_code = "lease_output_capped",
            requested_output_tokens = requested, applied_output_tokens = output, "model output capped by lease");
    }
    Ok((ticket, output))
}

pub(crate) fn log_lease_rejection(model: &str, blocked: Block) {
    let (http_status, _, _, _) = block_error(blocked);
    let (reason_code, reservation_milli, lease_budget_milli) = match blocked {
        Block::NoLease => ("lease_missing", 0, 0),
        Block::Expired => ("lease_expired", 0, 0),
        Block::Exhausted => ("lease_exhausted", 0, 0),
        Block::TooLarge { reserve, budget } => ("lease_request_too_large", reserve, budget),
        Block::Cutoff(CutoffReason::Balance) => ("balance_exhausted", 0, 0),
        Block::Cutoff(CutoffReason::Quota) => ("quota_exhausted", 0, 0),
        Block::Cutoff(_) => ("lease_cutoff", 0, 0),
    };
    warn!(model = %model, stage = "lease", reason_code, http_status = http_status.as_u16(),
        reservation_milli, lease_budget_milli, "model request rejected");
}

pub(crate) fn log_upstream_status(model: &str, status: StatusCode) {
    if !status.is_success() {
        warn!(model = %model, stage = "upstream", reason_code = "model_upstream_http",
            http_status = status.as_u16(), "model request rejected");
    }
}

/// Anthropic usage 是否是完整的最终用量：输入、输出都是数字。
fn usage_complete(u: &Value) -> bool {
    ["input_tokens", "output_tokens"].iter().all(|k| u.get(*k).is_some_and(Value::is_u64))
}

/// HTTP 状态是 2xx，但响应体本身是 Anthropic 的 `{"type":"error",...}`：上游把业务错误裹在了 200 里。
fn is_business_error_body(v: &Value) -> bool {
    v["type"] == "error"
}

pub struct Router {
    pub(crate) state: Arc<State>,
    pub(crate) pool_store: Option<Arc<crate::route_apply::Store>>,
    local_token: String,
    gate: crate::runtime_gate::Gate,
    /// 遵从环境变量代理的默认客户端
    http: reqwest::Client,
    direct: reqwest::Client,
    /// route.proxy 指定代理时的客户端，按代理地址缓存
    proxied: Mutex<HashMap<String, reqwest::Client>>,
    pub(crate) usage_tx: mpsc::UnboundedSender<UsageRecord>,
}

impl Router {
    pub fn new(
        state: Arc<State>,
        local_token: String,
        http: reqwest::Client,
        usage_tx: mpsc::UnboundedSender<UsageRecord>,
    ) -> Arc<Self> {
        let direct = client_builder().no_proxy().build().expect("http client");
        Arc::new(Self {
            state,
            pool_store: None,
            local_token,
            http,
            direct,
            proxied: Mutex::default(),
            gate: Default::default(),
            usage_tx,
        })
    }

    pub fn with_route_pool_execution(mut self: Arc<Self>, store: Arc<crate::route_apply::Store>) -> Arc<Self> {
        Arc::get_mut(&mut self).expect("configure the router before sharing").pool_store = Some(store);
        self
    }

    pub fn app(self: Arc<Self>) -> AxumRouter {
        AxumRouter::new()
            .route("/v1/messages", post(messages))
            .route(COUNT_TOKENS_PATH, post(messages))
            .route("/v1/responses", post(crate::responses::responses))
            .route("/v1/chat/completions", post(crate::responses::chat_completions))
            .route(
                "/v1/onex/desktop/codex-turn",
                post(crate::desktop_sessions::codex_turn).layer(DefaultBodyLimit::max(4096)),
            )
            .route("/v1/onex/desktop/ready", post(crate::desktop_sessions::ready))
            .route(
                "/v1/onex/workbuddy/session",
                post(crate::workbuddy_turns::session).layer(DefaultBodyLimit::max(4096)),
            )
            .route("/v1/onex/workbuddy/turn", post(crate::workbuddy_turns::observe).layer(DefaultBodyLimit::max(4096)))
            .route(
                "/v1/onex/desktop/session",
                post(crate::desktop_sessions::ingest).layer(DefaultBodyLimit::max(2 * 1024 * 1024)),
            )
            .layer(DefaultBodyLimit::max(MAX_BODY))
            .with_state(self)
    }

    pub(crate) fn session_for(&self, h: &HeaderMap) -> Result<Option<crate::state::LaunchBinding>, ()> {
        self.session_for_model(h, None)
    }

    pub(crate) fn session_for_model(&self, h: &HeaderMap, requested: Option<&str>) -> Result<Option<crate::state::LaunchBinding>, ()> {
        // Claude Code 用 ANTHROPIC_API_KEY 时发 x-api-key，用 ANTHROPIC_AUTH_TOKEN 时发 Bearer。
        let token = local_bearer(h).ok_or(())?;
        if token.as_bytes().ct_eq(self.local_token.as_bytes()).into() {
            return Ok(self.state.active_session.read().unwrap().clone().map(|session_id| {
                crate::state::LaunchBinding {
                    delegation: None,
                    approved_model: None,
                    session_id,
                    agent: String::new(),
                    release_id: None,
                    first_native_session: None,
                }
            }));
        }
        self.state
            .launch_tokens
            .read()
            .unwrap()
            .get(token)
            .cloned()
            .or_else(|| self.state.desktop_sessions.model(token))
            .or_else(|| {
                if h.get_all("x-api-key").iter().count() > 1 || h.get_all(header::AUTHORIZATION).iter().count() > 1 {
                    return None;
                }
                let mut ids = h.get_all("x-conversation-request-id").iter();
                let generation = ids.next().map(|v| v.to_str()).transpose().ok()?;
                if ids.next().is_some() {
                    return None;
                }
                let mut sessions = h.get_all("x-conversation-id").iter();
                let native = sessions.next().and_then(|value| value.to_str().ok()).filter(|_| {
                    sessions.next().is_none()
                        && !h.get_all("x-agent-purpose").iter().any(|value| value == "conversation_topic")
                });
                self.state.workbuddy_turns.resolve_selected(token, generation, native, requested)
            })
            .map(Some)
            .ok_or(())
    }

    pub(crate) async fn bind_codex_cli(
        &self,
        headers: &HeaderMap,
        binding: &mut crate::state::LaunchBinding,
    ) -> Result<(), ()> {
        if binding.delegation.is_some() && !headers.contains_key("x-codex-turn-metadata") {
            return Err(());
        }
        if binding.agent != "codex" || !headers.contains_key("x-codex-turn-metadata") {
            return Ok(());
        }
        if headers.contains_key("x-api-key") || headers.get_all(header::AUTHORIZATION).iter().count() != 1 {
            return Err(());
        }
        let thread = crate::desktop_sessions::native_turn(headers).ok_or(())?.thread_id;
        let token = local_bearer(headers).ok_or(())?;
        let history = self.state.codex_history.read().unwrap().get(token).cloned().ok_or(())?;
        let id = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                // Codex may send before the new thread's rollout is visible.
                let history = history.clone();
                if let Some(id) = tokio::task::spawn_blocking(move || history.bind(thread)).await.map_err(|_| ())? {
                    return Ok(id);
                }
                if !self.state.launch_tokens.read().unwrap().contains_key(token) {
                    return Err(());
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .map_err(|_| ())??;
        if !self.state.launch_tokens.read().unwrap().contains_key(token) {
            return Err(());
        }
        binding.session_id = id;
        binding.first_native_session = None;
        Ok(())
    }

    pub(crate) fn route_and_rate(
        &self,
        model: &str,
        protocol: AgentProtocol,
        binding: Option<&crate::state::LaunchBinding>,
    ) -> Result<SelectedRoute, RouteSelectionError> {
        // 显式路由门禁：模型池隔离流程中不走任何上游，先于旧配置判断。
        if self.state.route_pool_engaged() {
            return Err(RouteSelectionError::RoutePoolPending);
        }
        let cfg = self.state.config.read().unwrap();
        if cfg.policy_blocked
            || ((cfg.capability_contract.is_some()
                || cfg.policy.is_some()
                || binding.is_some_and(|b| b.release_id.is_some() && crate::state::is_desktop_agent(&b.agent)))
                && !binding.is_some_and(|binding| {
                    cfg.agents.iter().any(|release| {
                        release.agent == binding.agent && binding.release_id.as_deref() == Some(release.id.as_str())
                    })
                }))
        {
            return Err(RouteSelectionError::ReleaseNotAllowed);
        }
        if cfg.balance_stopped() {
            return Err(RouteSelectionError::BalanceExhausted);
        }
        let agent = binding.map(|binding| binding.agent.as_str());
        let route = protocol.select_agent_route(&cfg, model, agent).ok_or_else(|| {
            if matches!(agent, Some("workbuddy" | "codex-desktop" | "claude-desktop" | "deepseek-desktop")) {
                return RouteSelectionError::ModelNotAllowed;
            }
            match select_route(&cfg.routes, model) {
                Some(route) => RouteSelectionError::Incompatible(route.protocol.clone()),
                None => RouteSelectionError::NotFound,
            }
        })?;
        let rate = pick_rate(&cfg.rates, &route.model_id, now_ms()).cloned();
        let key = match &cfg.policy {
            Some(policy) => policy.keys.get(&route.provider_id).cloned(),
            None => self.state.secrets.read().unwrap().get(&route.provider_id).cloned().map(Zeroizing::new),
        };
        let rules = cfg.policy.as_ref().map(|p| p.runtime.clone()).unwrap_or_default();
        let owner =
            cfg.policy.as_ref().map(|p| (p.summary.tenant_id.clone(), p.summary.user_id.clone())).unwrap_or_default();
        let backups = cfg
            .policy
            .as_ref()
            .filter(|_| rules.failover)
            .map(|p| {
                cfg.routes
                    .iter()
                    .rev()
                    .filter(|r| {
                        r.model_id == route.model_id
                            && r.protocol == route.protocol
                            && r.provider_id != route.provider_id
                    })
                    .filter_map(|r| Some((r.clone(), p.keys.get(&r.provider_id)?.clone())))
                    .collect()
            })
            .unwrap_or_default();
        let execution = Execution { revision: cfg.revision, rules, owner, backups, images_required: false };
        Ok(SelectedRoute { route: route.clone(), rate, key, execution })
    }

    /// 回环地址一律直连；`proxy` 为 `"none"` 直连，为 URL 用指定代理；不填用环境变量代理。
    pub(crate) fn client_for(&self, url: &str, proxy: Option<&str>) -> Result<reqwest::Client, String> {
        let host = reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default();
        if matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1") {
            return Ok(self.direct.clone());
        }
        match proxy {
            None => Ok(self.http.clone()),
            Some("none") => Ok(self.direct.clone()),
            Some(p) => {
                let mut m = self.proxied.lock().unwrap();
                if let Some(c) = m.get(p) {
                    return Ok(c.clone());
                }
                let proxy = reqwest::Proxy::all(p).map_err(|e| e.to_string())?;
                let c = client_builder().proxy(proxy).build().map_err(|e| e.to_string())?;
                m.insert(p.to_string(), c.clone());
                Ok(c)
            }
        }
    }
}

/// 上游只设连接超时：流式响应可能持续很久，读超时由 Agent 自己判断。
/// 不跟随重定向：router 只能看到已选中路由的那次请求结果，3xx 要原样交给客户端处理，
/// 不能让 reqwest 在背后换地址重发，那样既绕过了租约的同路重试限制，也无法计量中间那次尝试。
pub fn client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
}

/// 精确匹配优先，然后是最长前缀（`claude-*`），最后是 `*`。
pub fn select_route<'a>(routes: &'a [Route], model: &str) -> Option<&'a Route> {
    select_ranked_route(routes, model, |_| Some(0))
}

/// Match the exact name advertised by the contract for a managed WorkBuddy model.
pub(crate) fn select_workbuddy_route<'a>(routes: &'a [Route], model: &str) -> Option<&'a Route> {
    select_managed_desktop_route(routes, model, AgentProtocol::Chat)
}

/// 忽略入口不支持的上游。相同匹配精度时优先同协议，其他并列沿用原路由顺序。
fn select_ranked_route<'a>(
    routes: &'a [Route],
    model: &str,
    priority: impl Fn(&Route) -> Option<u8>,
) -> Option<&'a Route> {
    let exact = routes
        .iter()
        .rev()
        .filter(|route| route.model == model)
        .filter_map(|route| Some((priority(route)?, route)))
        .max_by_key(|(rank, _)| *rank);
    if let Some((_, route)) = exact {
        return Some(route);
    }
    routes
        .iter()
        .rev()
        .filter_map(|route| {
            let prefix = route.model.strip_suffix('*').filter(|prefix| model.starts_with(prefix))?;
            Some(((prefix.len(), priority(route)?), route))
        })
        .max_by_key(|(rank, _)| *rank)
        .map(|(_, route)| route)
}

pub(crate) fn select_codex_desktop_route<'a>(routes: &'a [Route], model: &str) -> Option<&'a Route> {
    select_managed_desktop_route(routes, model, AgentProtocol::Responses)
}

pub(crate) fn select_claude_desktop_route<'a>(routes: &'a [Route], model: &str) -> Option<&'a Route> {
    select_managed_desktop_route(routes, model, AgentProtocol::Messages)
}

fn select_managed_desktop_route<'a>(routes: &'a [Route], model: &str, protocol: AgentProtocol) -> Option<&'a Route> {
    select_ranked_route(routes, model, |route| {
        if route.model.ends_with('*') && route.upstream_model.as_deref() != Some(model) {
            return None;
        }
        protocol.upstream_priority(&route.protocol)
    })
}

fn scoped_desktop_route<'a>(routes: &'a [Route], model: &str, protocol_allowed: fn(&str) -> bool) -> Option<&'a Route> {
    let compatible = routes.iter().filter(|route| protocol_allowed(&route.protocol));
    compatible.clone().find(|route| route.model == model).or_else(|| {
        compatible
            .filter_map(|route| {
                let prefix = route.model.strip_suffix('*')?;
                (model.starts_with(prefix) && route.upstream_model.as_deref() == Some(model))
                    .then_some((prefix.len(), route))
            })
            .max_by_key(|(length, _)| *length)
            .map(|(_, route)| route)
    })
}

pub(crate) fn local_bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-api-key")
        .and_then(|value| value.to_str().ok())
        .or_else(|| headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok())?.strip_prefix("Bearer "))
}

fn claude_session_id(request: &Value) -> Option<uuid::Uuid> {
    #[derive(Deserialize)]
    struct NativeIdentity {
        session_id: uuid::Uuid,
    }
    let user_id = request["metadata"]["user_id"].as_str()?;
    if user_id.len() > 4096 {
        return None;
    }
    serde_json::from_str::<NativeIdentity>(user_id).ok().map(|identity| identity.session_id)
}

async fn bind_kimi_session(state: &State, headers: &HeaderMap, native: &Value) -> Option<String> {
    let token = local_bearer(headers)?;
    let native = native.as_str()?.to_owned();
    let history = state.kimi_history.read().unwrap().get(token).cloned()?;
    let id = tokio::task::spawn_blocking(move || history.bind(&native)).await.ok()??;
    state.launch_tokens.read().unwrap().contains_key(token).then_some(id)
}

async fn messages(AxState(rt): AxState<Arc<Router>>, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let started = Instant::now();
    let counts_tokens = uri.path() == COUNT_TOKENS_PATH;
    let prompt = (!counts_tokens)
        .then(|| rt.state.desktop_sessions.take_deepseek_prompt(&headers, AgentProtocol::Messages))
        .flatten();
    let managed_deepseek_turn = prompt.is_some();
    let claude_window = rt.state.desktop_sessions.is_claude_window(&headers);
    let (binding, documents) = match prompt {
        Some((binding, documents)) => (Ok(Some(binding)), documents),
        None if claude_window => (Ok(None), Vec::new()),
        None => (rt.session_for(&headers), Vec::new()),
    };
    let Ok(mut binding) = binding else {
        return anthropic_error(
            StatusCode::UNAUTHORIZED,
            "authentication_error",
            "OneX 本机令牌无效。请从 OneX Desktop 重新启动这个 Agent。",
        );
    };
    let deepseek = binding.as_ref().is_some_and(|claim| claim.agent == "deepseek-desktop");
    if binding.as_ref().is_some_and(|claim| {
        if deepseek {
            !managed_deepseek_turn
        } else {
            AgentProtocol::for_agent(&claim.agent).is_some_and(|protocol| protocol != AgentProtocol::Messages)
        }
    }) {
        return anthropic_error(
            StatusCode::FORBIDDEN,
            "permission_error",
            "这个本机令牌无权使用 Anthropic Messages 接口。",
        );
    }
    let mut req: Value = match serde_json::from_slice(&body) {
        Ok(v @ Value::Object(_)) => v,
        _ => return anthropic_error(StatusCode::BAD_REQUEST, "invalid_request_error", "请求体不是有效的 JSON 对象。"),
    };
    if let Err(message) = crate::desktop_sessions::project_prompt_documents(&mut req, &documents) {
        return anthropic_error(StatusCode::BAD_REQUEST, "invalid_request_error", message);
    }
    let Some(model) = req.get("model").and_then(Value::as_str).map(str::to_owned) else {
        return anthropic_error(StatusCode::BAD_REQUEST, "invalid_request_error", "请求缺少 model 字段。");
    };
    if deepseek && binding.as_ref().and_then(|claim| claim.approved_model.as_deref()) != Some(model.as_str()) {
        return anthropic_error(StatusCode::FORBIDDEN, "permission_error", "该会话本次请求未获准使用此模型。");
    }
    if claude_window {
        let Some(native) = claude_session_id(&req).filter(|_| !headers.contains_key("x-api-key")) else {
            return anthropic_error(
                StatusCode::FORBIDDEN,
                "permission_error",
                "未能核对本次 Claude Desktop 原生会话。",
            );
        };
        binding = rt.state.desktop_sessions.bind_claude_window(&headers, native, &model).await;
        if binding.is_none() {
            return anthropic_error(StatusCode::FORBIDDEN, "permission_error", "该原生会话或模型未获得 OneX 授权。");
        }
    }
    let claude_desktop = binding.as_ref().filter(|claim| claim.agent == "claude-desktop");
    if let Some(claim) = claude_desktop {
        if !claude_window {
            let native = rt.state.desktop_sessions.claude_native_id(&headers);
            if headers.contains_key("x-api-key") || native.is_none() || native != claude_session_id(&req) {
                return anthropic_error(
                    StatusCode::FORBIDDEN,
                    "permission_error",
                    "未能核对本次 Claude Desktop 原生会话。",
                );
            }
        }
        if claim.approved_model.as_deref() != Some(model.as_str()) {
            return anthropic_error(StatusCode::FORBIDDEN, "permission_error", "该模型未获当前 OneX 能力合约授权。");
        }
    }
    if !counts_tokens
        && let Some(claim) = binding.as_mut().filter(|claim| claim.agent == "claude-code")
        && let Some(native) = claude_session_id(&req)
    {
        let history =
            local_bearer(&headers).and_then(|token| rt.state.claude_history.read().unwrap().get(token).cloned());
        if let Some(history) = history
            && let Ok(Some(id)) = tokio::task::spawn_blocking(move || history.bind(native)).await
        {
            claim.session_id = id;
        }
    }
    if !counts_tokens
        && let Some(claim) = binding.as_mut().filter(|claim| claim.agent == "kimi-code")
        && let Some(native) = req["metadata"].get("user_id").filter(|value| !value.is_null())
    {
        let Some(id) = bind_kimi_session(&rt.state, &headers, native).await else {
            return anthropic_error(StatusCode::FORBIDDEN, "permission_error", "未能核对本次 Kimi Code 原生会话。");
        };
        claim.session_id = id;
        // The vendor supplied an exact session. A discovery notification must not overwrite it.
        claim.first_native_session = None;
    }
    let session_id = binding.as_ref().map(|claim| claim.session_id.clone());
    let stream = req.get("stream").and_then(Value::as_bool).unwrap_or(false);

    let SelectedRoute { mut route, rate, key, mut execution } =
        match rt.route_and_rate(&model, AgentProtocol::Messages, binding.as_ref()) {
            Ok(selection) => selection,
            Err(RouteSelectionError::ReleaseNotAllowed) => {
                return anthropic_error(StatusCode::FORBIDDEN, "permission_error", "此 Agent 发行已不在生效合约中。");
            }
            Err(RouteSelectionError::ModelNotAllowed) => {
                return anthropic_error(StatusCode::FORBIDDEN, "permission_error", "此模型已不在生效合约中。");
            }
            Err(RouteSelectionError::BalanceExhausted) => {
                let blocked = Block::Cutoff(CutoffReason::Balance);
                log_lease_rejection(&model, blocked);
                return block_response(blocked);
            }
            Err(RouteSelectionError::RoutePoolPending) => {
                return anthropic_error(StatusCode::FORBIDDEN, "permission_error", ROUTE_POOL_PENDING_MESSAGE);
            }
            Err(RouteSelectionError::NotFound) => {
                return anthropic_error(
                    StatusCode::NOT_FOUND,
                    "not_found_error",
                    &format!("OneX 没有为模型 {model} 配置路由，请联系管理员开通，或换用已开通的模型。"),
                );
            }
            Err(RouteSelectionError::Incompatible(protocol)) => {
                return anthropic_error(
                    StatusCode::NOT_IMPLEMENTED,
                    "api_error",
                    &format!("OneX Edge 暂不支持 {protocol} 协议的上游。"),
                );
            }
        };
    let first_native_session = binding.and_then(|claim| claim.first_native_session);
    let to_chat = route.protocol == "openai_chat";
    if deepseek
        && crate::route_select::required_features("anthropic", &req).contains(crate::route_select::feature::IMAGES)
    {
        if !crate::desktop_sessions::accepts_images(&route) {
            return anthropic_error(
                StatusCode::FORBIDDEN,
                "permission_error",
                "当前签约模型的渠道没有核验图片输入能力。",
            );
        }
        execution.require_verified_images();
    }
    if counts_tokens && to_chat {
        return anthropic_error(
            StatusCode::NOT_IMPLEMENTED,
            "api_error",
            "此模型的上游使用 OpenAI Chat 协议，OneX 无法透传 Anthropic token 计数请求。",
        );
    }
    // 没有单价就无法计费，不放行。
    if !counts_tokens && rate.is_none() {
        warn!(model = %model, model_id = %route.model_id, "no rate for model");
        return anthropic_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "api_error",
            &format!("OneX 还没有收到模型 {model} 的计价配置，请稍后重试；如果持续出现，请联系管理员检查倍率表。"),
        );
    }
    let Some(mut key) = key else {
        return anthropic_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "api_error",
            "OneX 还没有收到这个模型的上游密钥。请确认 OneX Desktop 已登录并在线，稍后重试。",
        );
    };

    let path = uri.path_and_query().map(|p| p.as_str()).unwrap_or(uri.path());
    let (url, client) = match execution.prepare(&rt, &mut route, &mut key, path).await {
        Ok(v) => v,
        Err((status, msg)) => {
            return anthropic_error(
                status,
                if status == StatusCode::FORBIDDEN { "permission_error" } else { "api_error" },
                msg,
            );
        }
    };
    let input = estimate_input(&req);
    let mut permit =
        match execution.admit(&rt, &key, input, &mut req, if counts_tokens { &[] } else { &["max_tokens"] }) {
            Ok(permit) => permit,
            Err((code, msg)) => {
                return anthropic_error(
                    StatusCode::from_u16(code).unwrap(),
                    if code == 429 { "rate_limit_error" } else { "invalid_request_error" },
                    msg,
                );
            }
        };
    let mut max_tokens = req.get("max_tokens").and_then(Value::as_u64).unwrap_or(0);
    let deepseek_ticket = if deepseek && max_tokens > 0 {
        match admit_deepseek(
            &rt.state.lease,
            rate.as_ref().expect("a DeepSeek message requires a rate"),
            &model,
            input,
            max_tokens,
        ) {
            Ok((ticket, maximum)) => {
                max_tokens = maximum;
                req["max_tokens"] = maximum.into();
                Some(ticket)
            }
            Err(blocked) => {
                log_lease_rejection(&model, blocked);
                return block_response(blocked);
            }
        }
    } else {
        None
    };
    let upstream_model = route.upstream_model.clone().unwrap_or_else(|| model.clone());
    let body = if to_chat {
        // `?beta=true` 之类的查询参数属于 Anthropic，不带给 Chat 上游。
        match translate_messages_to_chat(&req, &route, &upstream_model) {
            Ok(v) => v,
            Err(msg) => return anthropic_error(StatusCode::BAD_REQUEST, "invalid_request_error", &msg),
        }
    } else {
        if upstream_model != model || execution.clamps_output() || deepseek_ticket.is_some() || !documents.is_empty() {
            req["model"] = Value::String(upstream_model.clone());
            Bytes::from(serde_json::to_vec(&req).unwrap())
        } else {
            body
        }
    };
    // Anthropic 的请求头（anthropic-version、anthropic-beta）对 Chat 上游没有意义，不转发。
    let mut out_headers = if to_chat {
        let mut h = HeaderMap::new();
        h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        h
    } else {
        forward_headers(&headers)
    };
    match route.auth {
        UpstreamAuth::XApiKey => out_headers.insert("x-api-key", header_value(&key)),
        UpstreamAuth::Bearer => {
            out_headers.insert(header::AUTHORIZATION, header_value(&format!("Bearer {}", key.as_str())))
        }
    };
    // 不要压缩，才能边转发边解析 SSE。
    out_headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("identity"));

    let mut out = Outbound { client, url, headers: out_headers, body };
    if counts_tokens {
        return forward_count_tokens(&rt, &mut execution, &mut permit, &mut out, path, &model).await;
    }

    let meter = Meter::new(rate.expect("a message requires a rate"), max_tokens, input);
    let ticket =
        match deepseek_ticket.map_or_else(|| rt.state.lease.admit_model(&route.model_id, meter.reservation), Ok) {
            Ok(t) => t,
            Err(b) => {
                log_lease_rejection(&model, b);
                return block_response(b);
            }
        };
    rt.state.upstream.lock().unwrap().inflight += 1;

    let rec = UsageRecord {
        request_id: id::new("req"),
        message_id: None,
        provider_id: route.provider_id.clone(),
        model,
        model_id: route.model_id.clone(),
        upstream_model,
        tokens: Tokens::default(),
        usage_final: false,
        cost_milli: 0,
        lease_id: None,
        outcome: Outcome::UpstreamError,
        stream,
        started_at_ms: now_ms(),
        duration_ms: 0,
        session_id,
    };
    let messages_to_chat = to_chat.then_some(&req);
    let mut req = Req { rt: rt.clone(), rec, meter, ticket, started, first_native_session, permit };

    // A connect error proves the request did not reach the upstream.
    let mut attempt = 0;
    let resp = loop {
        attempt += 1;
        let send = out.send();
        let r = tokio::select! {
            biased;
            b = req.ticket.stopped() => {
                req.rec.outcome = Outcome::Stopped(b);
                req.finish();
                return block_response(b);
            }
            r = send => r,
        };
        let e = match r {
            Ok(resp) => break resp,
            Err(e) => e,
        };
        // 连不上时请求肯定没到上游，按零计；其余情况上游可能已经处理并收费，标待结算。
        let reached = !e.is_connect();
        warn!(request_id = %req.rec.request_id, provider_id = %req.rec.provider_id, attempt, reached, error = %e.without_url(), "upstream request failed");
        let fallback = if !reached {
            execution.next(&rt, &mut out, &mut req.permit, path, &req.rec.model, messages_to_chat).await
        } else {
            None
        };
        if reached || (fallback.is_none() && attempt >= 2) {
            req.rec.usage_final = !reached;
            req.finish();
            return anthropic_error(StatusCode::BAD_GATEWAY, "api_error", "OneX 连接上游模型服务失败，请稍后重试。");
        }
        req.record_failed_attempt(true);
        if let Some((provider, model)) = fallback {
            req.rec.provider_id = provider;
            req.rec.upstream_model = model;
        }
    };

    let status = resp.status();
    log_upstream_status(&req.rec.model, status);
    let resp_headers = response_headers(resp.headers());
    let is_sse = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/event-stream"));

    if to_chat {
        return chat_response(req, resp, status, is_sse, stream).await;
    }

    if status.is_success() && is_sse {
        let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(16);
        tokio::spawn(pump(req, resp, tx, None));
        let body = Body::from_stream(tokio_stream_from(rx));
        return (status, resp_headers, body).into_response();
    }

    // 非流式，或上游返回错误：读完整个响应再转发。
    let (mut req, bytes) = match req.read_body(resp).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    let parsed = serde_json::from_slice::<Value>(&bytes).ok();
    if status.is_success() && parsed.as_ref().is_some_and(is_business_error_body) {
        // HTTP 200 却裹着业务错误体：不算成功终态，也不计 token。
        warn!(request_id = %req.rec.request_id, "upstream returned a business error body with a 2xx status");
        req.rec.outcome = Outcome::UpstreamStatus(status.as_u16());
        req.rec.usage_final = true;
    } else if status.is_success() {
        req.rec.outcome = Outcome::Ok;
        if let Some(v) = &parsed {
            req.rec.message_id = v.get("id").and_then(Value::as_str).map(str::to_owned);
            if let Some(u) = v.get("usage") {
                apply_usage(&mut req.meter.tokens, u);
                req.rec.usage_final = usage_complete(u);
            }
        }
        if !req.rec.usage_final {
            // 2xx 却没有完整 usage：只按已见部分计（可能是 0），标待结算，不拿预留充数。
            warn!(request_id = %req.rec.request_id, "upstream response has no complete usage");
        }
        req = match req.check_budget() {
            Ok(r) => r,
            Err(r) => return *r,
        };
    } else {
        req.rec.outcome = Outcome::UpstreamStatus(status.as_u16());
        // 上游 4xx/5xx 不计 token。
        req.rec.usage_final = true;
    }
    req.finish();
    (status, resp_headers, bytes).into_response()
}

async fn forward_count_tokens(
    rt: &Router,
    execution: &mut Execution,
    permit: &mut Option<crate::runtime_gate::Permit>,
    out: &mut Outbound,
    path: &str,
    model: &str,
) -> Response {
    let unavailable =
        || anthropic_error(StatusCode::BAD_GATEWAY, "api_error", "OneX 连接上游模型服务失败，请稍后重试。");
    let mut attempt = 0;
    loop {
        attempt += 1;
        if let Err(blocked) = rt.state.lease.check_access() {
            return block_response(blocked);
        }
        match out.send().await {
            Ok(response) => {
                let status = response.status();
                let headers = response_headers(response.headers());
                return match read_limited(response, MAX_UPSTREAM_BODY).await {
                    Ok(body) => (status, headers, body).into_response(),
                    Err(_) => unavailable(),
                };
            }
            Err(error) => {
                let connected = !error.is_connect();
                warn!(attempt, error = %error.without_url(), "upstream token count failed");
                if connected || (execution.next(rt, out, permit, path, model, None).await.is_none() && attempt >= 2) {
                    break;
                }
            }
        }
    }
    unavailable()
}

pub(crate) use crate::request_meter::estimate_request_fields;

fn estimate_input(req: &Value) -> u64 {
    estimate_request_fields(req, &["system", "messages", "tools"])
}

/// 进行中的请求：计量、租约票据和收尾。
struct Req {
    rt: Arc<Router>,
    rec: UsageRecord,
    meter: Meter,
    ticket: Ticket,
    permit: Option<crate::runtime_gate::Permit>,
    started: Instant,
    first_native_session: Option<tokio::sync::watch::Receiver<Option<String>>>,
}

impl Req {
    /// 读完整个上游响应。cutoff 或过期时放弃读取；读失败返回 502。失败时已结算。
    async fn read_body(self, resp: reqwest::Response) -> Result<(Req, Bytes), Response> {
        let mut req = self;
        let read = tokio::select! {
            r = read_limited(resp, MAX_UPSTREAM_BODY) => r,
            b = req.ticket.stopped() => {
                req.rec.outcome = Outcome::Stopped(b);
                req.finish();
                return Err(block_response(b));
            }
        };
        match read {
            Ok(b) => Ok((req, b)),
            Err(e) => {
                warn!(request_id = %req.rec.request_id, error = %e, "upstream body read failed");
                req.finish();
                Err(anthropic_error(StatusCode::BAD_GATEWAY, "api_error", "上游模型服务的响应中断，请重试。"))
            }
        }
    }

    /// 第一次尝试没收到响应头就失败了，另记一条 usage，之后重试。
    fn record_failed_attempt(&self, nothing_sent: bool) {
        let mut rec = self.rec.clone();
        rec.request_id = id::new("req");
        rec.outcome = Outcome::UpstreamError;
        rec.usage_final = nothing_sent;
        rec.lease_id = self.ticket.lease_id().map(str::to_owned);
        rec.duration_ms = self.started.elapsed().as_millis() as u64;
        info!(request_id = %rec.request_id, retry_of = %self.rec.request_id, "upstream attempt failed before headers; retrying once");
        self.rt.note_upstream(&rec);
        self.rt.record_usage(rec, self.first_native_session.clone());
    }

    /// 非流式响应读完后按实际花费检查额度，和流式一样：越过额度的内容不发给客户端。
    /// 越过时已结算并返回给客户端的错误响应。
    fn check_budget(mut self) -> Result<Req, Box<Response>> {
        let cost = cost_milli(&self.meter.rate, &self.meter.final_tokens(self.rec.usage_final));
        let Err(b) = self.ticket.update(cost) else { return Ok(self) };
        warn!(request_id = %self.rec.request_id, cost_milli = cost, "response over lease budget; withheld");
        self.rec.outcome = Outcome::Stopped(b);
        self.finish();
        Err(Box::new(block_response(b)))
    }

    fn finish(self) {
        let Req { rt, mut rec, meter, ticket, started, first_native_session, permit: _permit } = self;
        if let Outcome::Stopped(blocked) = rec.outcome {
            log_lease_rejection(&rec.model, blocked);
        }
        // 用量不完整时只按已见部分计价，标 complete=false，预留绝不当作已发生的花费。
        rec.tokens = meter.final_tokens(rec.usage_final);
        rec.cost_milli = cost_milli(&meter.rate, &rec.tokens);
        rec.lease_id = ticket.finish(rec.cost_milli);
        rec.duration_ms = started.elapsed().as_millis() as u64;
        info!(
            request_id = %rec.request_id,
            provider_id = %rec.provider_id,
            model = %rec.model,
            outcome = %rec.outcome.as_str(),
            input = rec.tokens.input,
            output = rec.tokens.output,
            cache_read = rec.tokens.cache_read,
            cache_write = rec.tokens.cache_write,
            cost_milli = rec.cost_milli,
            usage_final = rec.usage_final,
            duration_ms = rec.duration_ms,
            "request done"
        );
        rt.note_upstream(&rec);
        rt.note_local_usage(&rec);
        {
            let mut u = rt.state.upstream.lock().unwrap();
            u.inflight = u.inflight.saturating_sub(1);
            u.completed += 1;
        }
        rt.record_usage(rec, first_native_session);
    }
}

impl Router {
    pub(crate) fn note_local_usage(&self, usage: &UsageRecord) {
        let mut state = self.state.upstream.lock().unwrap();
        let total = &mut state.local_usage;
        total.cost_milli = total.cost_milli.saturating_add(usage.cost_milli.max(0) as u64);
        total.model_duration_ms = total.model_duration_ms.saturating_add(usage.duration_ms);
        total.input_tokens = total.input_tokens.saturating_add(usage.tokens.input);
        total.output_tokens = total.output_tokens.saturating_add(usage.tokens.output);
    }

    pub(crate) fn record_usage(
        &self,
        mut rec: UsageRecord,
        first_native_session: Option<tokio::sync::watch::Receiver<Option<String>>>,
    ) {
        let Some(mut session) = first_native_session else {
            let _ = self.usage_tx.send(rec);
            return;
        };
        if let Some(id) = session.borrow().clone() {
            rec.session_id = Some(id);
            let _ = self.usage_tx.send(rec);
            return;
        }
        // A fast response can finish before the capture loop sees the first transcript.
        // If no verified session ever appears, preserve the usage under the launch ID.
        let usage = self.usage_tx.clone();
        tokio::spawn(async move {
            let _ = tokio::time::timeout(Duration::from_secs(1), session.wait_for(Option::is_some)).await;
            if let Some(id) = session.borrow().clone() {
                rec.session_id = Some(id);
            }
            let _ = usage.send(rec);
        });
    }

    pub(crate) fn note_upstream(&self, rec: &UsageRecord) {
        let entry = (rec.outcome.as_str(), rec.request_id.clone(), now_ms());
        let mut u = self.state.upstream.lock().unwrap();
        if rec.outcome == Outcome::UpstreamError {
            u.last_error = Some(entry.clone());
        }
        u.last = Some(entry);
    }
}

/// Chat 上游的响应：流开始前的错误转成 Anthropic 错误；SSE 边译边转；非流式整包转换。
async fn chat_response(req: Req, resp: reqwest::Response, status: StatusCode, is_sse: bool, stream: bool) -> Response {
    let client_model = req.rec.model.clone();
    if status.is_success() && is_sse && stream {
        let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(16);
        tokio::spawn(pump(req, resp, tx, Some(chat::StreamTranslator::new(&client_model))));
        let headers = [(header::CONTENT_TYPE, "text/event-stream"), (header::CACHE_CONTROL, "no-cache")];
        return (StatusCode::OK, headers, Body::from_stream(tokio_stream_from(rx))).into_response();
    }
    let (mut req, bytes) = match req.read_body(resp).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    if !status.is_success() {
        req.rec.outcome = Outcome::UpstreamStatus(status.as_u16());
        req.rec.usage_final = true;
        req.finish();
        let (kind, msg) = chat::error_to_anthropic(status.as_u16(), &bytes);
        return anthropic_error(status, kind, &msg);
    }
    // 非流式客户端拿到了 SSE（上游无视 stream:false）也照样译完再整包返回。
    let parsed = if is_sse {
        collect_chat_sse(&bytes, &client_model)
    } else {
        serde_json::from_slice::<Value>(&bytes)
            .map_err(|_| "上游响应不是有效的 JSON。".to_string())
            .and_then(|v| chat::response_to_anthropic(&v, &client_model))
    };
    match parsed {
        Ok((msg, has_usage)) => {
            if has_usage {
                apply_usage(&mut req.meter.tokens, &msg["usage"]);
            }
            req.rec.usage_final = has_usage;
            req.rec.outcome = Outcome::Ok;
            let req = match req.check_budget() {
                Ok(r) => r,
                Err(r) => return *r,
            };
            req.finish();
            axum::Json(msg).into_response()
        }
        Err(e) => {
            warn!(request_id = %req.rec.request_id, error = %e, "chat response conversion failed");
            req.finish();
            anthropic_error(StatusCode::BAD_GATEWAY, "api_error", &format!("OneX 无法转换上游模型的响应：{e}"))
        }
    }
}

/// 把一整段 Chat SSE 译完，聚合成一个 Anthropic message。
fn collect_chat_sse(bytes: &[u8], client_model: &str) -> Result<(Value, bool), String> {
    let mut split = Splitter::default();
    let mut tr = chat::StreamTranslator::new(client_model);
    let mut out = Vec::new();
    let mut step = chat::Step::Continue;
    // Some providers close the body without sending the final event separator.
    'input: for chunk in [bytes, b"\n\n"] {
        let batch = split.push_framed(chunk);
        for (_, event) in &batch.events {
            step = tr.push(event, &mut out);
            if step != chat::Step::Continue {
                break 'input;
            }
        }
        if batch.oversized {
            return Err("上游的流式响应单行或单个事件超过了字节上限。".to_string());
        }
    }
    if step == chat::Step::Continue {
        step = tr.eof(&mut out);
    }
    if step != chat::Step::Done {
        return Err("上游的流式响应不完整。".into());
    }
    let mut content: Vec<Value> = Vec::new();
    let mut json_buf: Vec<String> = Vec::new();
    let mut msg = Value::Null;
    for ev in &out {
        let v: Value = serde_json::from_str(&ev.data).unwrap();
        match ev.event.as_deref() {
            Some("message_start") => msg = v["message"].clone(),
            Some("content_block_start") => {
                content.push(v["content_block"].clone());
                json_buf.push(String::new());
            }
            Some("content_block_delta") => {
                let i = v["index"].as_u64().unwrap() as usize;
                let d = &v["delta"];
                if let Some(t) = d.get("text").and_then(Value::as_str) {
                    let cur = content[i]["text"].as_str().unwrap_or("").to_string();
                    content[i]["text"] = (cur + t).into();
                } else if let Some(p) = d.get("partial_json").and_then(Value::as_str) {
                    json_buf[i].push_str(p);
                }
            }
            Some("message_delta") => {
                msg["stop_reason"] = v["delta"]["stop_reason"].clone();
                msg["usage"] = v["usage"].clone();
            }
            _ => {}
        }
    }
    for (i, b) in content.iter_mut().enumerate() {
        if b["type"] == "tool_use" {
            let s = if json_buf[i].is_empty() { "{}" } else { &json_buf[i] };
            b["input"] = serde_json::from_str(s).map_err(|_| "上游返回的工具参数不是有效 JSON。".to_string())?;
        }
    }
    msg["content"] = content.into();
    Ok((msg, tr.usage_final()))
}

/// 把上游 SSE 转发给客户端，直到上游结束、上游出错、客户端断开或租约中断。
/// `tr` 不为空时上游是 Chat，逐事件译成 Anthropic 再发。
async fn pump(
    mut req: Req,
    mut resp: reqwest::Response,
    tx: mpsc::Sender<Result<Bytes, std::io::Error>>,
    mut tr: Option<chat::StreamTranslator>,
) {
    let mut split = Splitter::default();
    let mut stopped = false;
    let mut translated = Vec::new();
    // Chat 上游在流里报的错，translator 已经输出了 error 事件
    let mut reported = false;
    let outcome = 'pump: loop {
        let chunk = tokio::select! {
            // 慢流期间客户端断开也要及时发现，不能等到上游下一个字节。
            _ = tx.closed() => break Outcome::ClientCancelled,
            b = req.ticket.stopped() => break Outcome::Stopped(b),
            c = resp.chunk() => c,
        };
        let chunk = match (chunk, tr.as_mut()) {
            // Chat 上游结束：有终态就补发 message_delta 和 message_stop
            (Ok(None), Some(t)) => {
                translated.clear();
                let step = t.eof(&mut translated);
                for ev in &translated {
                    observe(&mut req.rec, &mut req.meter, &mut stopped, ev);
                }
                if step == chat::Step::Done {
                    if let Err(b) = req.ticket.update(req.meter.seen_cost()) {
                        break Outcome::Stopped(b);
                    }
                    break tokio::select! {
                        r = tx.send(Ok(chat::encode(&translated))) => {
                            if r.is_ok() { Outcome::Ok } else { Outcome::ClientCancelled }
                        }
                        b = req.ticket.stopped() => Outcome::Stopped(b),
                    };
                }
                warn!(request_id = %req.rec.request_id, "chat upstream ended without finish_reason");
                break Outcome::UpstreamError;
            }
            (c, _) => c,
        };
        match chunk {
            Ok(Some(c)) => {
                let batch = split.push_framed(&c);
                let mut upstream_errored = false;
                let out = if let Some(t) = tr.as_mut() {
                    translated.clear();
                    for (_, ev) in &batch.events {
                        let step = t.push(ev, &mut translated);
                        if step != chat::Step::Continue {
                            upstream_errored = step == chat::Step::UpstreamError;
                            break;
                        }
                    }
                    for ev in &translated {
                        observe(&mut req.rec, &mut req.meter, &mut stopped, ev);
                    }
                    chat::encode(&translated)
                } else {
                    let mut end = batch.raw.len();
                    for (event_end, ev) in &batch.events {
                        upstream_errored = is_upstream_error_event(ev);
                        if !upstream_errored {
                            observe(&mut req.rec, &mut req.meter, &mut stopped, ev);
                        }
                        if upstream_errored || stopped {
                            end = *event_end;
                            break;
                        }
                    }
                    batch.raw.slice(..end)
                };
                // 先计价再转发：越过额度的那批字节不发给客户端。
                if !batch.events.is_empty() {
                    if let Err(b) = req.ticket.update(req.meter.seen_cost()) {
                        break Outcome::Stopped(b);
                    }
                }
                if !out.is_empty() {
                    let sent = tokio::select! {
                        r = tx.send(Ok(out)) => r.is_ok(),
                        // 客户端读得慢、写被阻塞时，cutoff 也要能打断。
                        b = req.ticket.stopped() => break 'pump Outcome::Stopped(b),
                    };
                    if !sent {
                        break Outcome::ClientCancelled;
                    }
                }
                if upstream_errored {
                    warn!(request_id = %req.rec.request_id, "upstream reported an error event mid-stream");
                    reported = true;
                    break Outcome::UpstreamError;
                }
                // message_stop 已经是协议终态，不依赖上游之后再 EOF 或关连接。
                if stopped {
                    break Outcome::Ok;
                }
                if batch.oversized {
                    warn!(request_id = %req.rec.request_id, "upstream SSE line or event exceeded the byte limit");
                    break Outcome::UpstreamError;
                }
            }
            Ok(None) if stopped => break Outcome::Ok,
            Ok(None) => {
                warn!(request_id = %req.rec.request_id, partial = split.has_partial(), "upstream stream ended before message_stop");
                break Outcome::UpstreamError;
            }
            Err(e) => {
                warn!(request_id = %req.rec.request_id, error = %e.without_url(), "upstream stream error");
                break Outcome::UpstreamError;
            }
        }
    };
    // 先丢掉上游响应，关闭上游连接，再处理收尾。
    drop(resp);
    // 流在中途被打断：先把打开的块关上，Anthropic 客户端才能正确显示 error
    if let (Some(t), true) = (tr.as_mut(), !matches!(outcome, Outcome::Ok | Outcome::ClientCancelled)) {
        let mut closing = Vec::new();
        t.abort(&mut closing);
        if !closing.is_empty() {
            let _ = tokio::time::timeout(Duration::from_secs(1), tx.send(Ok(chat::encode(&closing)))).await;
        }
    }
    // 译出的 message_delta 总带 usage 字段，是否收到真实的尾部用量以 translator 为准
    if let Some(t) = &tr {
        req.rec.usage_final = t.usage_final();
    }
    let ev = match outcome {
        _ if reported => None,
        Outcome::UpstreamError => {
            Some(sse_error("api_error", None, "上游模型服务的连接中断，本次回复不完整，请重试。"))
        }
        Outcome::Stopped(b) => {
            let (_, kind, code, msg) = block_error(b);
            Some(sse_error(kind, Some(code), &format!("{msg}本次回复已被中断。")))
        }
        _ => None,
    };
    if let Some(ev) = ev {
        // 客户端不读时不能卡住收尾。
        let _ = tokio::time::timeout(Duration::from_secs(1), tx.send(Ok(ev))).await;
    }
    req.rec.outcome = outcome;
    req.finish();
}

/// Anthropic 原生上游在流中途报的真实错误：`event: error`，`data.type == "error"`。
/// 和路由自己补发的截断错误用同一事件名，靠事件名判不出来，所以看 payload 的 `type`。
fn is_upstream_error_event(ev: &Event) -> bool {
    ev.event.as_deref() == Some("error") && serde_json::from_str::<Value>(&ev.data).is_ok_and(|v| v["type"] == "error")
}

fn observe(rec: &mut UsageRecord, m: &mut Meter, stopped: &mut bool, ev: &Event) {
    let ty = ev.event.as_deref().unwrap_or("");
    if !matches!(ty, "message_start" | "message_delta" | "message_stop" | "content_block_delta") {
        return;
    }
    let Ok(v) = serde_json::from_str::<Value>(&ev.data) else { return };
    match ty {
        "message_start" => {
            let msg = &v["message"];
            rec.message_id = msg.get("id").and_then(Value::as_str).map(str::to_owned);
            if let Some(u) = msg.get("usage") {
                // 有的兼容上游在 message_start 里全给 0，只在终帧报真实数字；0 不算报过输入。
                apply_usage(&mut m.tokens, u);
                m.input_reported = u.get("input_tokens").and_then(Value::as_u64).is_some_and(|n| n > 0);
            }
        }
        "content_block_delta" => {
            let d = &v["delta"];
            let n: usize = ["text", "partial_json", "thinking"]
                .iter()
                .filter_map(|k| d.get(*k).and_then(Value::as_str))
                .map(str::len)
                .sum();
            m.est_output += estimate_tokens(n);
        }
        "message_delta" => {
            // message_delta 里的 usage 是累计值，出现就覆盖。
            // 只有 output_tokens 是数字、且输入侧已知（这里或 message_start 报过）才算最终用量；
            // 空对象或缺字段的 usage 不能冒充完整计量。
            if let Some(u) = v.get("usage") {
                apply_usage(&mut m.tokens, u);
                let input_here = u.get("input_tokens").is_some_and(Value::is_u64);
                m.input_reported |= input_here;
                rec.usage_final = u.get("output_tokens").is_some_and(Value::is_u64) && m.input_reported;
            }
        }
        _ => *stopped = true,
    }
}

fn apply_usage(t: &mut Tokens, u: &Value) {
    let get = |k: &str| u.get(k).and_then(Value::as_u64);
    // 只用非零值覆盖：有的兼容上游在 message_delta 里把没变的字段写成 0。
    let set = |dst: &mut u64, v: Option<u64>| {
        if let Some(n) = v.filter(|&n| n > 0 || *dst == 0) {
            *dst = n;
        }
    };
    set(&mut t.input, get("input_tokens"));
    set(&mut t.output, get("output_tokens"));
    set(&mut t.cache_read, get("cache_read_input_tokens"));
    set(&mut t.cache_write, get("cache_creation_input_tokens"));
}

/// (HTTP 状态, Anthropic error.type, errors.md 的 code, 中文说明)
pub(crate) fn block_error(b: Block) -> (StatusCode, &'static str, &'static str, &'static str) {
    const PAY: StatusCode = StatusCode::PAYMENT_REQUIRED;
    match b {
        Block::NoLease => (
            PAY,
            "billing_error",
            "lease_expired",
            "OneX 还没有拿到额度租约。请确认 OneX Desktop 已登录并能连上服务器，稍后重试。",
        ),
        Block::Expired => (
            PAY,
            "billing_error",
            "lease_expired",
            "OneX 额度租约已过期，暂时无法续约。请检查网络连接，恢复后会自动续约。",
        ),
        Block::Exhausted => (
            PAY,
            "billing_error",
            "balance_exhausted",
            "OneX 本机额度已用完，正在向服务器续约。请稍后重试；如果持续出现，请联系管理员充值橡皮。",
        ),
        Block::TooLarge { .. } => (
            PAY,
            "billing_error",
            "balance_exhausted",
            "这次请求按 max_tokens 预估的花费超过了 OneX 单个额度租约的上限。请调小 max_tokens 或缩短上下文后重试；如果需要更大的单次请求，请联系管理员调高租约额度。",
        ),
        Block::Cutoff(CutoffReason::Balance) => {
            (PAY, "billing_error", "balance_exhausted", "OneX 橡皮余额已用完，请联系管理员充值。")
        }
        Block::Cutoff(CutoffReason::Quota) => {
            (PAY, "billing_error", "quota_exhausted", "你或所在组的 OneX 橡皮配额已用完，请联系管理员调整配额。")
        }
        Block::Cutoff(CutoffReason::Disabled) => {
            (StatusCode::FORBIDDEN, "permission_error", "forbidden", "你的 OneX 账号或这台设备已被停用，请联系管理员。")
        }
        Block::Cutoff(CutoffReason::Contract) => {
            (StatusCode::FORBIDDEN, "permission_error", "forbidden", "租户合约已不允许继续使用模型，请联系管理员。")
        }
        Block::Cutoff(CutoffReason::Other) => {
            (StatusCode::FORBIDDEN, "permission_error", "forbidden", "OneX 服务器停止了模型访问，请联系管理员。")
        }
    }
}

fn block_response(b: Block) -> Response {
    let (status, kind, code, msg) = block_error(b);
    (status, axum::Json(error_body(kind, Some(code), msg))).into_response()
}

const HOP_BY_HOP: &[&str] =
    &["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade"];

fn forward_headers(h: &HeaderMap) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (k, v) in h {
        let n = k.as_str();
        if HOP_BY_HOP.contains(&n)
            || matches!(n, "host" | "content-length" | "authorization" | "x-api-key" | "accept-encoding" | "cookie")
        {
            continue;
        }
        out.append(k.clone(), v.clone());
    }
    out
}

pub(crate) fn response_headers(h: &reqwest::header::HeaderMap) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (k, v) in h {
        let n = k.as_str();
        if HOP_BY_HOP.contains(&n) || n == "content-length" || n == "set-cookie" {
            continue;
        }
        if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_ref()), HeaderValue::from_bytes(v.as_bytes())) {
            out.append(k, v);
        }
    }
    out
}

pub(crate) fn header_value(s: &str) -> HeaderValue {
    let mut v = HeaderValue::from_str(s).unwrap_or_else(|_| HeaderValue::from_static(""));
    v.set_sensitive(true);
    v
}

pub(crate) async fn read_limited(mut resp: reqwest::Response, max: usize) -> anyhow::Result<Bytes> {
    let mut buf = Vec::new();
    while let Some(c) = resp.chunk().await.map_err(|e| e.without_url())? {
        if buf.len() + c.len() > max {
            anyhow::bail!("upstream body over {max} bytes");
        }
        buf.extend_from_slice(&c);
    }
    Ok(buf.into())
}

pub(crate) fn tokio_stream_from<T: Send + 'static>(
    mut rx: mpsc::Receiver<T>,
) -> impl futures_util::Stream<Item = T> + Send {
    futures_util::stream::poll_fn(move |cx| rx.poll_recv(cx))
}

/// Anthropic 错误体。`code` 是 errors.md 的错误码，放在 `error.code`，Anthropic 客户端会忽略这个多余字段。
fn error_body(kind: &str, code: Option<&str>, message: &str) -> Value {
    let mut e = json!({"type": kind, "message": message});
    if let Some(c) = code {
        e["code"] = c.into();
    }
    json!({"type": "error", "error": e})
}

pub fn anthropic_error_body(kind: &str, message: &str) -> Value {
    error_body(kind, None, message)
}

pub fn anthropic_error(status: StatusCode, kind: &str, message: &str) -> Response {
    (status, axum::Json(anthropic_error_body(kind, message))).into_response()
}

fn sse_error(kind: &str, code: Option<&str>, message: &str) -> Bytes {
    Bytes::from(format!("event: error\ndata: {}\n\n", error_body(kind, code, message)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(model: &str, p: &str) -> Route {
        Route {
            model: model.into(),
            model_id: "mdl".into(),
            provider_id: p.into(),
            protocol: "anthropic".into(),
            base_url: "http://x".into(),
            upstream_model: None,
            auth: UpstreamAuth::XApiKey,
            proxy: None,
            maker_id: None,
            input_capabilities: None,
        }
    }

    fn rate() -> Rate {
        Rate {
            model_id: "mdl".into(),
            input_milli_per_mtok: 3_000,
            output_milli_per_mtok: 15_000,
            cache_read_milli_per_mtok: 300,
            cache_write_milli_per_mtok: 3_750,
            effective_from: None,
        }
    }

    fn rec() -> UsageRecord {
        UsageRecord {
            request_id: "r".into(),
            message_id: None,
            provider_id: "p".into(),
            model: "m".into(),
            model_id: "mdl".into(),
            upstream_model: "m".into(),
            tokens: Tokens::default(),
            usage_final: false,
            cost_milli: 0,
            lease_id: None,
            outcome: Outcome::UpstreamError,
            stream: true,
            started_at_ms: 0,
            duration_ms: 0,
            session_id: None,
        }
    }

    fn ev(e: &str, d: Value) -> Event {
        Event { event: Some(e.into()), data: d.to_string() }
    }

    #[test]
    fn claude_desktop_prefers_specificity_then_native_and_scopes_wildcards() {
        let mut wildcard = route("*", "wildcard");
        wildcard.protocol = "anthropic".into();
        wildcard.upstream_model = Some("gpt-test".into());
        let mut chat = route("gpt-test", "converted");
        chat.protocol = "openai_chat".into();
        let mut native = chat.clone();
        native.protocol = "anthropic".into();
        let routes = [wildcard, chat, native];
        assert_eq!(select_claude_desktop_route(&routes, "gpt-test").unwrap().protocol, "anthropic");
        assert_eq!(select_claude_desktop_route(&routes[..2], "gpt-test").unwrap().provider_id, "converted");
        assert!(select_claude_desktop_route(&routes, "unapproved").is_none());
    }

    #[test]
    fn route_selection() {
        let rs =
            [route("*", "any"), route("claude-*", "c"), route("claude-opus-*", "o"), route("claude-haiku-5-5", "h")];
        assert_eq!(select_route(&rs, "claude-haiku-5-5").unwrap().provider_id, "h");
        assert_eq!(select_route(&rs, "claude-opus-5-5").unwrap().provider_id, "o");
        assert_eq!(select_route(&rs, "claude-sonnet-5-5").unwrap().provider_id, "c");
        assert_eq!(select_route(&rs, "kimi-k3").unwrap().provider_id, "any");
        assert!(select_route(&rs[1..], "kimi-k3").is_none());
    }

    #[tokio::test]
    async fn claude_messages_use_the_selected_chat_models_system_layout() {
        let request = json!({
            "system": [{"type":"text","text":"initial instructions"}],
            "messages": [
                {"role":"user","content":"test prompt"},
                {"role":"system","content":[{"type":"text","text":"# Environment"}]}
            ]
        });
        let leading = json!([
            {"role":"system","content":"initial instructions\n\n# Environment"},
            {"role":"user","content":"test prompt"}
        ]);
        let mut primary = route("employee-model", "standard-provider");
        primary.protocol = "openai_chat".into();
        let client = client_builder().build().unwrap();
        let app = Router::new(Arc::new(State::default()), "daemon".into(), client.clone(), mpsc::unbounded_channel().0);
        let as_chat = |body: &Bytes| serde_json::from_slice::<Value>(body).unwrap();
        let standard = translate_messages_to_chat(&request, &primary, "standard-chat").unwrap();
        let in_order = json!([
            {"role":"system","content":"initial instructions"},
            {"role":"user","content":"test prompt"},
            {"role":"system","content":"# Environment"}
        ]);
        assert_eq!(as_chat(&standard)["messages"], in_order);
        for name in ["Qwen2.5-7B-Instruct", "Qwen3-32B"] {
            assert_eq!(as_chat(&translate_messages_to_chat(&request, &primary, name).unwrap())["messages"], in_order);
        }
        let mut backup = primary.clone();
        backup.provider_id = "registered-qwen-provider".into();
        backup.base_url = "http://127.0.0.1:1234".into();
        backup.upstream_model = Some("community/qwen3.8-27B".into());
        assert_eq!(
            as_chat(&translate_messages_to_chat(&request, &backup, "Qwen3.8-27B").unwrap())["messages"],
            leading
        );
        let mut execution = Execution {
            rules: Default::default(),
            owner: Default::default(),
            revision: 0,
            backups: vec![(backup, Zeroizing::new("fixture".into()))],
            images_required: false,
        };
        let mut out = Outbound { client, url: String::new(), headers: HeaderMap::new(), body: standard };
        assert_eq!(
            execution.next(&app, &mut out, &mut None, "/v1/messages", "employee-model", Some(&request)).await,
            Some(("registered-qwen-provider".into(), "community/qwen3.8-27B".into()))
        );
        assert_eq!(as_chat(&out.body)["messages"], leading);
    }

    #[test]
    fn restricted_routing_falls_back_only_for_previously_authorized_aliases() {
        use onex_core::ws::BalanceAlias;

        let mut fallback = route("floor", "cheap");
        fallback.protocol = "openai_chat".into();
        fallback.upstream_model = Some("floor-model".into());
        let mut config = ConfigSnapshot {
            routes: vec![fallback],
            policy: Some(crate::state::AppliedPolicy {
                summary: serde_json::from_value(json!({
                    "abi": 1, "tenant_id": "ten_test", "user_id": "usr_test", "device_id": "dev_test",
                    "policy_revision": 1, "platform_revision": 1, "groups": [], "display": []
                }))
                .unwrap(),
                notices: Vec::new(),
                keys: HashMap::new(),
                runtime: Default::default(),
                commerce_plan_id: None,
                search_tools: vec![],
                balance: Some(BalanceRouting {
                    mode: BalanceMode::Restricted,
                    aliases: vec![BalanceAlias { model: "claude-*".into(), protocol: "anthropic".into() }],
                }),
            }),
            ..Default::default()
        };
        assert_eq!(
            AgentProtocol::Messages
                .select_config_route(&config, "claude-large")
                .map(|route| route.provider_id.as_str()),
            Some("cheap"),
        );
        assert!(AgentProtocol::Messages.select_config_route(&config, "unknown-model").is_none());
        assert!(AgentProtocol::Responses.select_config_route(&config, "claude-large").is_none());
        config.policy.as_mut().unwrap().balance.as_mut().unwrap().aliases.extend([
            BalanceAlias { model: "large-*".into(), protocol: "openai_chat".into() },
            BalanceAlias { model: "large-approved".into(), protocol: "openai_chat".into() },
        ]);
        let desktop = |name: &str| AgentProtocol::Chat.select_agent_route(&config, name, Some("workbuddy"));
        assert_eq!(desktop("large-approved").unwrap().provider_id, "cheap");
        assert!(desktop("large-invented").is_none());
        config.policy.as_mut().unwrap().balance.as_mut().unwrap().mode = BalanceMode::Normal;
        assert!(AgentProtocol::Messages.select_config_route(&config, "claude-large").is_none());
    }

    #[test]
    fn workbuddy_routes_only_exact_names_and_fixed_wildcard_targets() {
        let mut wildcard = route("vendor-*", "provider");
        wildcard.protocol = "openai_chat".into();
        wildcard.upstream_model = Some("vendor-approved".into());
        let mut alias = wildcard.clone();
        alias.model = "member-model".into();
        let mut messages = alias.clone();
        messages.protocol = "anthropic".into();
        let mut responses = alias.clone();
        responses.protocol = "openai_responses".into();
        let config = ConfigSnapshot { routes: vec![messages, wildcard, alias, responses], ..Default::default() };
        let desktop = |name: &str| AgentProtocol::Chat.select_agent_route(&config, name, Some("workbuddy"));
        assert_eq!(desktop("member-model").unwrap().protocol, "openai_chat");
        assert_eq!(select_codex_desktop_route(&config.routes, "member-model").unwrap().protocol, "openai_responses");
        assert!(desktop("vendor-approved").is_some());
        assert!(desktop("vendor-invented").is_none());
        assert!(desktop("vendor-*").is_none());
        assert!(AgentProtocol::Chat.select_config_route(&config, "vendor-invented").is_some());
    }

    #[tokio::test]
    async fn managed_messages_switches_to_the_signed_backup_before_transmission_and_caps_output() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = listener.local_addr().unwrap();
        let capture = Arc::new(Mutex::new(None));
        let seen = capture.clone();
        let server = AxumRouter::new().route(
            "/v1/messages",
            post(move |h: HeaderMap, axum::Json(body): axum::Json<Value>| async move {
                *seen.lock().unwrap() = Some((h, body));
                axum::Json(json!({"id":"upstream","usage":{"input_tokens":1,"output_tokens":1}}))
            }),
        );
        tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
        let dead = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap();
        let mut primary = route("model", "one");
        primary.base_url = format!("http://{dead}");
        let mut backup = route("model", "two");
        backup.base_url = format!("http://{endpoint}");
        backup.upstream_model = Some("backup-native".into());
        let state = Arc::new(State::default());
        let summary = serde_json::from_value(json!({"abi":2,"tenant_id":"t","user_id":"u","device_id":"d",
            "policy_revision":1,"platform_revision":1,"groups":[],"display":[]}))
        .unwrap();
        *state.config.write().unwrap() = ConfigSnapshot {
            revision: 17,
            routes: vec![primary, backup],
            rates: vec![rate()],
            agents: vec![
                serde_json::from_value(json!({"id":"rel","agent":"claude-code","version":"1","os":"darwin",
                "arch":"arm64","url":"unused","sha256":"unused","size":1}))
                .unwrap(),
            ],
            policy: Some(crate::state::AppliedPolicy {
                summary,
                notices: vec![],
                balance: None,
                commerce_plan_id: None,
                search_tools: vec![],
                keys: [
                    ("one".into(), Zeroizing::new("primary-key".into())),
                    ("two".into(), Zeroizing::new("backup-key".into())),
                ]
                .into(),
                runtime: onex_core::ws::RuntimeRules {
                    max_output: Some(11),
                    failover: true,
                    public_egress: Some(false),
                    ..Default::default()
                },
            }),
            ..Default::default()
        };
        state.launch_tokens.write().unwrap().insert(
            "launch".into(),
            crate::state::LaunchBinding {
                delegation: None,
                agent: "claude-code".into(),
                release_id: Some("rel".into()),
                approved_model: None,
                first_native_session: None,
                session_id: "session".into(),
            },
        );
        state
            .lease
            .grant(
                &serde_json::from_value(json!({"id":"g","lease_id":"lease","expires_at":format_ms(now_ms()+60000),
            "budget_milli":100000,"seq":1}))
                .unwrap(),
            )
            .unwrap();
        let (tx, mut usage) = mpsc::unbounded_channel();
        let router = Router::new(state, "local".into(), client_builder().no_proxy().build().unwrap(), tx);
        let mut headers = HeaderMap::new();
        headers.insert("x-api-key", "launch".parse().unwrap());
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        let response = messages(
            AxState(router),
            "/v1/messages".parse().unwrap(),
            headers,
            Bytes::from_static(br#"{"model":"model","messages":[],"max_tokens":99}"#),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let (headers, body) = capture.lock().unwrap().take().unwrap();
        assert_eq!(headers["x-api-key"], "backup-key");
        assert_eq!(body["model"], "backup-native");
        assert_eq!(body["max_tokens"], 11);
        let attempt = usage.recv().await.unwrap();
        assert_eq!(attempt.provider_id, "one");
        assert_eq!(attempt.cost_milli, 0);
        let success = usage.recv().await.unwrap();
        assert_eq!(success.provider_id, "two");
        assert_eq!(success.model_id, "mdl");
    }

    #[tokio::test]
    async fn codex_responses_charge_the_requested_native_thread() {
        use std::path::Path;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let upstream = tokio::spawn(async move {
            let app = AxumRouter::new().route(
                "/v1/responses",
                post(|| async { axum::Json(json!({"id":"upstream","usage":{"input_tokens":5,"output_tokens":3}})) }),
            );
            axum::serve(listener, app).await.unwrap();
        });
        let config = tempfile::tempdir().unwrap();
        let foreign_config = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let foreign_cwd = tempfile::tempdir().unwrap();
        let write_rollout = |config: &Path, cwd: &Path, thread: &str| {
            let path = config.join("sessions/2026/11/23");
            std::fs::create_dir_all(&path).unwrap();
            let row = json!({"type":"session_meta", "payload":{"id":thread,"cwd":cwd}});
            std::fs::write(path.join(format!("rollout-2026-11-23T12-00-00-{thread}.jsonl")), format!("{row}\n"))
                .unwrap();
        };
        let first = "80e68dcc-912e-48ce-9589-abd8edbb1973";
        let second = "70e68dcc-912e-48ce-9589-abd8edbb1973";
        let other_launch = "60e68dcc-912e-48ce-9589-abd8edbb1973";
        let other_workspace = "50e68dcc-912e-48ce-9589-abd8edbb1973";
        let turn = "40e68dcc-912e-48ce-9589-abd8edbb1973";
        write_rollout(config.path(), cwd.path(), first);
        write_rollout(config.path(), cwd.path(), second);
        write_rollout(foreign_config.path(), cwd.path(), other_launch);
        write_rollout(config.path(), foreign_cwd.path(), other_workspace);

        let state = Arc::new(State::default());
        let mut fixture = route("model", "p");
        fixture.protocol = "openai_responses".into();
        fixture.base_url = format!("http://{addr}");
        *state.config.write().unwrap() =
            ConfigSnapshot { routes: vec![fixture], rates: vec![rate()], ..Default::default() };
        state.secrets.write().unwrap().insert("p".into(), "fixture-key".into());
        let (_first_tx, watch) = tokio::sync::watch::channel(Some("first-discovered".into()));
        state.launch_tokens.write().unwrap().insert(
            "codex-window".into(),
            crate::state::LaunchBinding {
                delegation: None,
                session_id: "launch-placeholder".into(),
                agent: "codex".into(),
                release_id: None,
                approved_model: None,
                first_native_session: Some(watch),
            },
        );
        state.codex_history.write().unwrap().insert(
            "codex-window".into(),
            Arc::new(crate::native_capture::CodexHistory::new(
                config.path().into(),
                cwd.path().into(),
                "dev-account-A".into(),
            )),
        );
        state
            .lease
            .grant(
                &serde_json::from_value(json!({"id":"g","lease_id":"lease", "expires_at":format_ms(now_ms()+60000),
            "budget_milli":100000,"seq":1}))
                .unwrap(),
            )
            .unwrap();
        let (tx, mut usage) = mpsc::unbounded_channel();
        let rt = Router::new(state, "daemon".into(), client_builder().no_proxy().build().unwrap(), tx);
        let headers = |thread: Option<&str>| {
            let mut headers = HeaderMap::new();
            headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer codex-window"));
            if let Some(thread) = thread {
                let metadata = json!({"thread_id":thread,"turn_id":turn,"session_id":first});
                headers.insert("x-codex-turn-metadata", metadata.to_string().parse().unwrap());
                headers.insert("thread-id", thread.parse().unwrap());
            }
            headers
        };
        let infer = |headers| {
            crate::responses::responses(
                AxState(rt.clone()),
                headers,
                Bytes::from_static(br#"{"model":"model","input":"continue","max_output_tokens":20}"#),
            )
        };
        for native in [first, second, first] {
            assert_eq!(infer(headers(Some(native))).await.status(), StatusCode::OK);
            let expected = crate::native_capture::session_id("dev-account-A", "codex", native);
            assert_eq!(usage.recv().await.unwrap().session_id.as_deref(), Some(expected.as_str()));
        }
        // Older clients without native metadata can still use discovery.
        assert_eq!(infer(headers(None)).await.status(), StatusCode::OK);
        assert_eq!(usage.recv().await.unwrap().session_id.as_deref(), Some("first-discovered"));
        let mut conflict = headers(Some(first));
        conflict.insert("thread-id", second.parse().unwrap());
        assert_eq!(infer(conflict).await.status(), StatusCode::FORBIDDEN);
        for thread in [other_launch, other_workspace] {
            assert_eq!(infer(headers(Some(thread))).await.status(), StatusCode::FORBIDDEN);
        }
        assert!(usage.try_recv().is_err());
        upstream.abort();
    }

    #[tokio::test]
    async fn kimi_model_requests_follow_exact_native_sessions() {
        use std::path::Path;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let upstream = tokio::spawn(async move {
            let app = AxumRouter::new().route(
                "/v1/messages",
                post(|| async { axum::Json(json!({"id":"upstream","usage":{"input_tokens":5,"output_tokens":3}})) }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let device = tempfile::tempdir().unwrap();
        let other_device = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let other_cwd = tempfile::tempdir().unwrap();
        let config = device.path().join("agents/kimi-code/profiles/launch-a/kimi");
        let foreign_config = other_device.path().join("agents/kimi-code/profiles/launch-b/kimi");
        let write_session = |config: &Path, cwd: &Path, workspace: &str, native: &str| {
            let path = config.join("sessions").join(workspace).join(native);
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(path.join("state.json"), json!({"id":native,"cwd":cwd}).to_string()).unwrap();
        };
        let first = "session_80e68dcc-912e-48ce-9589-abd8edbb1973";
        let second = "session_70e68dcc-912e-48ce-9589-abd8edbb1973";
        let foreign = "session_60e68dcc-912e-48ce-9589-abd8edbb1973";
        let wrong_workspace = "session_50e68dcc-912e-48ce-9589-abd8edbb1973";
        write_session(&config, cwd.path(), "wd_current", first);
        write_session(&config, cwd.path(), "wd_current", second);
        write_session(&foreign_config, cwd.path(), "wd_current", foreign);
        write_session(&config, other_cwd.path(), "wd_elsewhere", wrong_workspace);

        let state = Arc::new(State::default());
        let mut fixture = route("model", "p");
        fixture.base_url = format!("http://{addr}");
        *state.config.write().unwrap() =
            ConfigSnapshot { routes: vec![fixture], rates: vec![rate()], ..Default::default() };
        state.secrets.write().unwrap().insert("p".into(), "fixture-key".into());
        let (_first_tx, first_native_session) = tokio::sync::watch::channel(Some("previous-discovery".into()));
        state.launch_tokens.write().unwrap().insert(
            "kimi-window".into(),
            crate::state::LaunchBinding {
                delegation: None,
                session_id: "launch-placeholder".into(),
                agent: "kimi-code".into(),
                release_id: None,
                approved_model: None,
                first_native_session: Some(first_native_session),
            },
        );
        state.kimi_history.write().unwrap().insert(
            "kimi-window".into(),
            Arc::new(crate::kimi_launch::KimiHistory::new(
                device.path().to_path_buf(),
                config,
                cwd.path().to_path_buf(),
                "device-a".into(),
            )),
        );
        state
            .lease
            .grant(
                &serde_json::from_value(json!({
                    "id":"g","lease_id":"lease","expires_at":format_ms(now_ms()+60000),"budget_milli":100000,"seq":1
                }))
                .unwrap(),
            )
            .unwrap();

        let (tx, mut usage) = mpsc::unbounded_channel();
        let router = Router::new(state, "daemon".into(), client_builder().no_proxy().build().unwrap(), tx);
        let send = |native| {
            let mut body = json!({"model":"model","messages":[],"max_tokens":8});
            if let Some(native) = native {
                body["metadata"] = json!({"user_id":native});
            }
            let mut headers = HeaderMap::new();
            headers.insert("x-api-key", HeaderValue::from_static("kimi-window"));
            messages(AxState(router.clone()), "/v1/messages".parse().unwrap(), headers, Bytes::from(body.to_string()))
        };
        for native in [first, second, first] {
            assert_eq!(send(Some(native)).await.status(), StatusCode::OK);
            let recorded = tokio::time::timeout(Duration::from_secs(2), usage.recv()).await.unwrap().unwrap();
            let expected = crate::native_capture::session_id("device-a", "kimi-code", native);
            assert_eq!(recorded.session_id.as_deref(), Some(expected.as_str()));
        }
        for invalid in [foreign, wrong_workspace, "../legacy"] {
            assert_eq!(send(Some(invalid)).await.status(), StatusCode::FORBIDDEN);
            assert!(usage.try_recv().is_err());
        }
        assert_eq!(send(None).await.status(), StatusCode::OK);
        let recorded = tokio::time::timeout(Duration::from_secs(2), usage.recv()).await.unwrap().unwrap();
        assert_eq!(recorded.session_id.as_deref(), Some("previous-discovery"));
        upstream.abort();
    }

    #[test]
    fn usage_from_events() {
        let mut rec = rec();
        let mut m = Meter::new(rate(), 1000, 0);
        let mut stopped = false;
        observe(
            &mut rec,
            &mut m,
            &mut stopped,
            &ev(
                "message_start",
                json!({"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":10,"output_tokens":1,"cache_read_input_tokens":100,"cache_creation_input_tokens":20}}}),
            ),
        );
        assert_eq!(m.tokens, Tokens { input: 10, output: 1, cache_read: 100, cache_write: 20 });
        assert!(m.input_reported && !rec.usage_final);
        observe(
            &mut rec,
            &mut m,
            &mut stopped,
            &ev("message_delta", json!({"type":"message_delta","usage":{"output_tokens":42}})),
        );
        assert_eq!(m.tokens, Tokens { input: 10, output: 42, cache_read: 100, cache_write: 20 });
        assert!(rec.usage_final && !stopped);
        observe(&mut rec, &mut m, &mut stopped, &ev("message_stop", json!({"type":"message_stop"})));
        assert!(stopped);
        assert_eq!(rec.message_id.as_deref(), Some("msg_1"));
    }

    #[test]
    fn zero_fields_in_delta_do_not_erase_start_usage() {
        let mut rec = rec();
        let mut m = Meter::new(rate(), 0, 0);
        let mut s = false;
        observe(
            &mut rec,
            &mut m,
            &mut s,
            &ev("message_start", json!({"message":{"usage":{"input_tokens":10,"cache_read_input_tokens":5}}})),
        );
        observe(
            &mut rec,
            &mut m,
            &mut s,
            &ev("message_delta", json!({"usage":{"input_tokens":0,"cache_read_input_tokens":0,"output_tokens":7}})),
        );
        assert_eq!(m.tokens, Tokens { input: 10, output: 7, cache_read: 5, cache_write: 0 });
    }

    #[test]
    fn seen_cost_never_includes_reservation() {
        let mut rec = rec();
        // 预留 = 1000 × 15000 / 1e6 = 15，只用于放行
        let mut m = Meter::new(rate(), 1000, 0);
        assert_eq!(m.reservation, 15);
        assert_eq!(m.seen_cost(), 0);
        let mut s = false;
        observe(
            &mut rec,
            &mut m,
            &mut s,
            &ev("message_start", json!({"message":{"usage":{"input_tokens":0,"output_tokens":0}}})),
        );
        assert!(!m.input_reported);
        assert_eq!(m.seen_cost(), 0);
        // 6000 字节 ≈ 2000 token ≈ 30
        let text = "x".repeat(6000);
        observe(
            &mut rec,
            &mut m,
            &mut s,
            &ev("content_block_delta", json!({"delta":{"type":"text_delta","text":text}})),
        );
        assert_eq!(m.est_output, 2000);
        assert_eq!(m.seen_cost(), 30);
        // 中断时按已见部分计
        assert_eq!(m.final_tokens(false).output, 2000);
    }

    #[test]
    fn incomplete_delta_usage_is_not_final() {
        let mut m = Meter::new(rate(), 1000, 0);
        let mut s = false;
        // 空对象、缺 output_tokens、output_tokens 不是数字：都不算最终用量
        for u in [json!({}), json!({"input_tokens": 5}), json!({"output_tokens": "7"}), json!({"output_tokens": null})]
        {
            let mut r = rec();
            observe(&mut r, &mut m, &mut s, &ev("message_delta", json!({"usage": u})));
            assert!(!r.usage_final, "{u}");
        }
        // 有输出数字，但输入侧从没报过（message_start 只有 0 占位）：仍不完整
        let mut r = rec();
        observe(&mut r, &mut m, &mut s, &ev("message_start", json!({"message":{"usage":{"input_tokens":0}}})));
        observe(&mut r, &mut m, &mut s, &ev("message_delta", json!({"usage":{"output_tokens":7}})));
        assert!(!r.usage_final);
        // 终帧同时报了输入和输出：完整
        observe(&mut r, &mut m, &mut s, &ev("message_delta", json!({"usage":{"input_tokens":3,"output_tokens":7}})));
        assert!(r.usage_final);
        assert!(usage_complete(&json!({"input_tokens":0,"output_tokens":0})));
        assert!(!usage_complete(&json!({"output_tokens":3})));
    }

    #[test]
    fn live_cost_after_usage_known_tracks_deltas() {
        let mut rec = rec();
        let mut m = Meter::new(rate(), 100_000, 0);
        let mut s = false;
        observe(
            &mut rec,
            &mut m,
            &mut s,
            &ev("message_start", json!({"message":{"usage":{"input_tokens":1_000_000,"output_tokens":1}}})),
        );
        // 输入 1M × 3000 = 3000，输出 1 token 向上取整后并入
        assert_eq!(m.seen_cost(), 3_000 + 1);
        observe(
            &mut rec,
            &mut m,
            &mut s,
            &ev("content_block_delta", json!({"delta":{"type":"input_json_delta","partial_json":"x".repeat(300_000)}})),
        );
        // 100_000 token × 15000 / 1e6 = 1500
        assert_eq!(m.seen_cost(), 4_500);
    }

    #[test]
    fn reservation_includes_estimated_input() {
        let req = json!({"model":"m","max_tokens":1000,"system":"x".repeat(300),
            "messages":[{"role":"user","content":[{"type":"text","text":"y".repeat(2700)},
                {"type":"image","source":{"type":"base64","media_type":"image/png", "data":
                    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwXhX6HwAEeAIy+TSxQAAAAABJRU5ErkJggg=="}}]}]});
        // Text, typed-block metadata, and the 1×1 image's 255-token visual reservation.
        let n = estimate_input(&req);
        assert!((1255..1275).contains(&n), "{n}");
        // 1000 输入 × 3000 + 1000 输出 × 15000 = 18
        assert_eq!(Meter::new(rate(), 1000, 1000).reservation, 18);
    }

    #[test]
    fn usage_item_matches_contract() {
        let mut r = rec();
        r.tokens = Tokens { input: 1, output: 2, cache_read: 3, cache_write: 4 };
        r.cost_milli = 9;
        r.outcome = Outcome::Stopped(Block::Cutoff(CutoffReason::Balance));
        r.lease_id = Some("lse_1".into());
        r.started_at_ms = 1_795_420_800_000;
        let v = r.to_item();
        for k in [
            "request_id",
            "session_id",
            "lease_id",
            "provider_id",
            "model",
            "input_tokens",
            "output_tokens",
            "cache_read_tokens",
            "cache_write_tokens",
            "cost_milli",
            "at",
            "status",
            "complete",
        ] {
            assert!(v.get(k).is_some(), "missing {k}");
        }
        assert_eq!(v["status"], "cutoff");
        assert_eq!(v["complete"], false);
        assert_eq!(v["at"], "2026-11-23T08:00:00Z");
    }

    #[test]
    fn header_filtering() {
        let mut h = HeaderMap::new();
        h.insert("x-api-key", "local".parse().unwrap());
        h.insert("authorization", "Bearer local".parse().unwrap());
        h.insert("anthropic-version", "2023-06-01".parse().unwrap());
        h.insert("anthropic-beta", "x".parse().unwrap());
        h.insert("host", "127.0.0.1".parse().unwrap());
        h.insert("connection", "keep-alive".parse().unwrap());
        let out = forward_headers(&h);
        assert_eq!(out.len(), 2);
        assert!(out.contains_key("anthropic-version") && out.contains_key("anthropic-beta"));
    }
}
