#[cfg(target_os = "macos")]
#[doc(hidden)]
pub mod attachment_pdf;
pub mod capture;
mod cave_capabilities;
mod lntn_draft;
mod lntn_client;
mod gngn;
mod cave_progress;
pub mod chat;
mod claude_desktop;
mod desktop_tools;
mod codex_capture;
#[doc(hidden)]
pub mod codex_desktop;
mod codex_launch;
pub mod credentials;
pub mod delegation;
mod deepseek_presets;
mod agent_install;
mod desktop_bundle;
mod desktop_launch;
pub mod desktop_sessions;
mod device_history;
mod diagnostics;
#[doc(hidden)]
pub mod hosted_search;
pub mod id;
pub mod ipc;
mod kimi_capture;
mod kimi_config;
mod kimi_launch;
pub mod lastgood;
pub mod launch;
pub mod lease;
#[cfg(target_os = "macos")]
mod macos_desktop_job;
pub mod managed_runtime;
mod native_capture;
pub mod outbox;
mod policy;
mod pool_egress;
mod pool_execution;
pub mod pricing;
mod request_meter;
mod responses;
pub mod route_apply;
pub mod route_select;
pub mod route_stage;
pub mod router;
mod runtime_gate;
pub mod secret;
pub mod sse;
pub mod state;
mod tools;
#[cfg(windows)]
mod windows_desktop_job;
#[cfg(windows)]
mod windows_dsh_protocol;
#[cfg(windows)]
#[doc(hidden)]
pub use windows_dsh_protocol::recover as recover_windows_dsh_protocol;
mod workbuddy_capture;
#[doc(hidden)]
pub mod workbuddy_hook;
mod workbuddy_turns;
mod workspace;
pub mod ws;

pub const BUILD_VERSION: &str = match option_env!("ONEX_EDGE_BUILD_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};
