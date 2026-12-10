//! onex：onexd 的命令行。
//!
//! ```text
//! onex login --tenant <租户 ID 或简称> --username <用户名> [--server <https://...>] [--name <设备名>]
//! onex run <claude-code|codex|kimi-code|deepseek-desktop|workbuddy|codex-desktop|claude-desktop> [--model <模型>] [--managed]   在当前目录启动指定 Agent
//!   受管 Agent 由 onexd 按 Server 下发的发行目录选型、下载、校验、缓存后启动
//! onex status
//! onex cave status             查看本机各受管 Agent 的洞天能力与装配状态
//! onex token <device_token>    调试用：直接交给 onexd 一个已有的 device_token，不落 Keychain
//! onex logout    注销并让 onexd 退出；重新拉起后用新身份登录
//! onex shutdown
//! onex shutdown-when-idle [PID]    更新器专用
//! onex --version
//! ```

mod login;
mod lntn_directories;
mod lntn_draft;

use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::num::NonZeroU32;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use onex_core::ipc::{CaveActionStatus, CaveCapabilities, Request, SOCKET_NAME};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// `onex run` 支持的 agent，以及对应的可执行文件名。
const AGENTS: &[(&str, &str)] = &[
    ("claude-code", "claude"),
    ("codex", "codex"),
    ("kimi-code", "kimi"),
    ("deepseek-desktop", "DeepSeek Harness"),
    ("workbuddy", "WorkBuddy"),
    ("codex-desktop", "Codex Desktop"),
    ("claude-desktop", "Claude Desktop"),
];

const USAGE: &str = "usage:
  onex login --tenant <租户 ID 或简称> --username <用户名> [--server <地址>] [--name <设备名>]
  onex login <邮箱或手机号> [--invite <邀请码>] [--tenant <租户>] [--server <地址>] [--name <设备名>]
  onex run <claude-code|codex|kimi-code|deepseek-desktop|workbuddy|codex-desktop|claude-desktop> [--model <模型>] [--managed]
  onex run codex --delegation <dlg_… 或 sdg_…> [--model <模型>]
  onex update <agent>
  onex status
  onex cave status
  onex lntn draft list [--cave <cav_id>] [--cursor <cursor>]
  onex lntn draft show <draft_id>
  onex lntn draft create <重试键>                  从标准输入读取草稿 JSON
  onex lntn draft edit <draft_id> <revision>      从标准输入读取变更字段 JSON
  onex lntn draft submit <draft_id> <revision>
  onex lntn status [目录]
  onex lntn init
  onex lntn bind <cav_id> [目录]
  onex lntn gngn start --cave                     在当前洞天启动共工
  onex lntn gngn start --task <子目录名>           在当前洞天创建小洞天并为该项工作启动共工
  onex lntn directories publish <目录>
  onex lntn directories clear
  onex token <device_token>
  onex logout
  onex shutdown
  onex shutdown-when-idle [PID]
  onex --version";

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--help" | "-h") if args.len() == 1 => {
            println!("{USAGE}");
            Ok(())
        }
        Some("--version" | "-V") if args.len() == 1 => {
            println!("onex {}", option_env!("ONEX_EDGE_BUILD_VERSION").unwrap_or(env!("CARGO_PKG_VERSION")));
            Ok(())
        }
        Some("login") => cmd_login(&args[1..]).await,
        Some("update") if args.len() == 2 && AGENTS.iter().any(|(agent, _)| *agent == args[1]) => {
            cmd_update(&args[1]).await
        }
        Some("status") if args.len() == 1 => print_reply(call(&Request::Status).await?),
        Some("cave") if args.len() == 2 && args[1] == "status" => {
            let status = call(&Request::Status).await?;
            if status["ok"] != true {
                return print_reply(status);
            }
            println!("{}", cave_status(&status));
            Ok(())
        }
        Some("lntn") if args.get(1).map(String::as_str) == Some("draft") => lntn_draft::run(&args[2..]).await,
        Some("lntn") if args.get(1).is_some_and(|arg| arg == "directories") => lntn_directories::run(&args[2..]).await,
        Some("lntn") if args.get(1).is_some_and(|arg| arg == "gngn") => cmd_gngn(&args[2..]).await,
        Some("lntn") => cmd_lntn(&args[1..]),
        Some("token") if args.len() == 2 => {
            print_reply(call(&Request::Login { token: args[1].clone(), server: None, device_id: None }).await?)
        }
        Some("logout") if args.len() == 1 => print_reply(call(&Request::Logout).await?),
        Some("shutdown") if args.len() == 1 => print_reply(call(&Request::Shutdown).await?),
        Some("shutdown-when-idle") if args.len() <= 2 => cmd_shutdown_when_idle(args.get(1).map(String::as_str)).await,
        Some("run") if args.len() >= 2 => cmd_run(&args[1], &args[2..]).await,
        _ => bail!("{USAGE}"),
    }
}

async fn cmd_gngn(args: &[String]) -> Result<()> {
    use onex_core::{directory::{Directory, valid_child_name}, ipc::GngnScope};
    let scope = match args {
        [cmd, flag] if cmd == "start" && flag == "--cave" => GngnScope::Cave,
        [cmd, flag, name] if cmd == "start" && flag == "--task" && valid_child_name(name) =>
            GngnScope::Task { child_name: name.clone() },
        _ => bail!("用法：onex lntn gngn start --cave 或 --task <可显示的单级子目录名>"),
    };
    let cwd = Directory::open(&std::env::current_dir()?)?;
    let parent = cwd.containing_cave()?.identity()?;
    let status = call(&Request::Status).await?;
    let device_id = status["device_id"].as_str().context("请先登录当前 Edge")?.to_owned();
    print_reply(call(&Request::LntnGngnStart { device_id, cwd: cwd.path().into(), parent, scope }).await?)
}

fn cmd_lntn(args: &[String]) -> Result<()> {
    use onex_core::lntn;

    match args.first().map(String::as_str) {
        Some("init") if args.len() == 1 => {
            println!("已初始化用户目录 {}", lntn::initialize()?.display());
        }
        Some("status") if args.len() <= 2 => {
            let dir = args.get(1).map_or_else(std::env::current_dir, |arg| Ok(PathBuf::from(arg)))?;
            let marker = lntn::discover(&dir)?;
            println!("{}", serde_json::to_string_pretty(&serde_json::json!({
                "initialized": lntn::is_initialized(),
                "root": marker.as_ref().map(|marker| &marker.root),
                "work_id": marker.and_then(|marker| marker.cave_id),
            }))?);
        }
        Some("bind") if (2..=3).contains(&args.len()) => {
            let dir = args.get(2).map_or_else(std::env::current_dir, |arg| Ok(PathBuf::from(arg)))?;
            lntn::bind(&dir, &args[1])?;
            println!("已记录本地洞天 {}。消息归属由服务端核对成员、设备和工作空间绑定。", args[1]);
        }
        _ => bail!("{USAGE}"),
    }
    Ok(())
}

fn cave_status(status: &Value) -> String {
    if status["logged_in"] != true {
        return "请先用 onex login 登录本机设备。".into();
    }
    if status["policy_blocked"] == true {
        return "等待设备策略同步。".into();
    }
    let mut sections = Vec::new();
    for agent in status["managed_agents"].as_array().into_iter().flatten() {
        let version = agent["installed_version"].as_str().or_else(|| agent["version"].as_str());
        let (Some(id), Some(version)) = (agent["id"].as_str(), version) else { continue };
        let Ok(caps) = serde_json::from_value::<CaveCapabilities>(agent["cave_capabilities"].clone()) else { continue };
        let mut lines = vec![format!("{id} · {version}")];
        for (label, capability) in [
            ("读取规则", caps.read_rules), ("查询洞天进度", caps.call_tools), ("核对派工草稿", caps.inspect_draft), ("启动委派任务", caps.start_task),
            ("恢复原会话", caps.resume_session), ("向原会话追加消息", caps.append_session),
        ] {
            let value = match capability {
                CaveActionStatus::Unavailable => "未提供",
                CaveActionStatus::Configured => "已下发，启动时装配",
                CaveActionStatus::Supported => "宿主支持，执行需派工授权",
            };
            lines.push(format!("  {label}  {value}"));
        }
        sections.push(lines.join("\n"));
    }
    if sections.is_empty() {
        return "本机尚无洞天能力报告。请确认 Edge 版本，以及租户为本设备分配的 Agent 和能力包。".into();
    }
    sections.join("\n\n")
}

async fn cmd_shutdown_when_idle(pid: Option<&str>) -> Result<()> {
    let expected_pid = pid
        .map(|pid| pid.parse::<NonZeroU32>().context("PID must be a positive integer"))
        .transpose()?
        .map(NonZeroU32::get);
    let reply = tokio::time::timeout(Duration::from_secs(5), call(&Request::ShutdownWhenIdle { expected_pid }))
        .await
        .context("timed out waiting for onexd to report whether updates can proceed")??;
    if reply["ok"] == false && reply["error"]["code"] == "agents_running" {
        println!("{}", serde_json::to_string_pretty(&reply)?);
        std::process::exit(3);
    }
    print_reply(reply)
}

async fn cmd_login(args: &[String]) -> Result<()> {
    let mut target = None;
    let mut username = None;
    let (mut invite, mut tenant, mut server, mut name) = (None, None, None, None);
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut val = || it.next().cloned().with_context(|| format!("{a} 需要一个值\n{USAGE}"));
        match a.as_str() {
            "--invite" => invite = Some(val()?),
            "--tenant" => tenant = Some(val()?),
            "--username" => username = Some(val()?),
            "--server" => server = Some(val()?),
            "--name" => name = Some(val()?),
            s if !s.starts_with("--") && target.is_none() => target = Some(s.to_string()),
            _ => bail!("{USAGE}"),
        }
    }
    if username.is_some() && (target.is_some() || invite.is_some()) {
        bail!("{USAGE}");
    }
    if target.is_none()
        && (username.as_ref().is_none_or(|s| s.trim().is_empty())
            || tenant.as_ref().is_none_or(|s| s.trim().is_empty()))
    {
        bail!("{USAGE}");
    }

    let daemon = socket_path()?;
    #[cfg(windows)]
    let info = onex_core::daemon::wait_for_device_info(&daemon, None).await.context("本机 OneX 服务没有就绪")?;
    #[cfg(not(windows))]
    let info = call(&Request::DeviceInfo).await?;
    let public_key = info["public_key"].as_str().context("onexd did not return a public key")?.to_string();
    let server = match server.or_else(|| info["server_url"].as_str().map(str::to_owned)) {
        Some(s) => s,
        None => {
            bail!("onexd 没有配置 Server（ONEX_SERVER），请用 --server 指定，例如 --server http://192.168.3.211:8080")
        }
    };
    let device_name = name.unwrap_or_else(default_device_name);
    let r = if let Some(username) = username {
        let tenant = tenant.as_deref().context(USAGE)?.trim();
        let password = rpassword::prompt_password("密码：").context("无法从终端读取密码")?;
        let a = login::PasswordLoginArgs {
            server: &server,
            tenant,
            username: username.trim(),
            password: &password,
            device_name: &device_name,
            public_key: &public_key,
            daemon: Some(&daemon),
        };
        login::login_password(&a).await?
    } else {
        let a = login::LoginArgs {
            server: server.clone(),
            target: target.context(USAGE)?,
            invite,
            tenant,
            device_name,
            public_key,
            daemon: Some(daemon),
        };
        login::login(&a, &mut prompt).await?
    };

    let action = if let Some(token) = r.device_token {
        let reply = call(&Request::Login { token, server: Some(server), device_id: Some(r.device_id.clone()) }).await?;
        if reply["ok"] != Value::Bool(true) {
            return print_reply(reply);
        }
        "已注册"
    } else {
        "已恢复"
    };
    println!("已登录租户「{}」，设备 {}{}。可用 onex status 查看连接状态。", r.tenant_name, r.device_id, action);
    Ok(())
}

/// 未知 agent 时报错并列出可选项。
fn agent_binary(agent: &str) -> Result<&'static str> {
    AGENTS.iter().find(|(name, _)| *name == agent).map(|(_, bin)| *bin).with_context(|| {
        let names: Vec<&str> = AGENTS.iter().map(|(name, _)| *name).collect();
        format!("未知的 agent「{agent}」，可选：{}\n{USAGE}", names.join("、"))
    })
}

/// `onex run <agent>` 后面那部分参数：`--model <值>`、`--managed`，顺序和重复不限，未知参数报错。
fn parse_run_flags(args: &[String]) -> Result<(Option<String>, bool, Option<String>)> {
    let mut model = None;
    let mut managed = false;
    let mut delegation = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--model" => model = Some(it.next().cloned().with_context(|| format!("--model 需要一个值\n{USAGE}"))?),
            "--managed" => managed = true,
            "--delegation" if delegation.is_none() => delegation = Some(it.next().cloned().context("--delegation 需要委派 ID")?),
            _ => bail!("{USAGE}"),
        }
    }
    Ok((model, managed, delegation))
}

/// Server 缓存模式和能力合约直接走受管发行。旧 Server 的 Claude Code 可从 PATH 启动，`--managed` 从发行目录
/// 自己选型、下载、校验、缓存后启动。环境完全按 onexd 给的来。
async fn cmd_run(agent: &str, args: &[String]) -> Result<()> {
    let binary = agent_binary(agent)?;
    let (model, managed, delegation) = parse_run_flags(args)?;
    if delegation.is_some() && agent != "codex" { bail!("付费委派目前需要受管 Codex CLI"); }
    let managed = if managed || agent != "claude-code" {
        true
    } else {
        let status = call(&Request::Status).await?;
        status["agent_cache"].as_bool().unwrap_or(false)
            || status["capability_contract"].is_object()
            || status["policy"].is_object()
            || status["policy_blocked"] == true
    };
    let env: BTreeMap<String, String> = std::env::vars().collect();
    #[cfg(windows)]
    let env = with_git_for_windows(env);
    let (program, version) = if managed {
        (None, None)
    } else {
        // Windows 的环境变量名大小写不敏感，`std::env::vars()` 多半给出 `Path` 而不是全大写的
        // `PATH`；精确字符串匹配会漏掉它，见 onexd/src/launch.rs 的 client_env_get 同一个问题。
        let path = env_get(&env, "PATH");
        let program = find_on_path(binary, path.map(String::as_str).unwrap_or("")).with_context(|| {
            format!("PATH 里找不到 {binary}。请先安装对应的 Agent，或加 --managed 让 onexd 自动下载")
        })?;
        let version = std::process::Command::new(&program)
            .arg("--version")
            .env_clear()
            .env("PATH", path.cloned().unwrap_or_default())
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
        (Some(program.to_string_lossy().into_owned()), version)
    };
    let cwd = std::env::current_dir()?;
    let delegated = delegation.is_some();
    let self_dispatch = delegation.as_ref().is_some_and(|id|id.starts_with("sdg_"));
    if self_dispatch {
        let directory = onex_core::directory::Directory::open(&cwd)?;
        eprintln!("OneX：本次使用已授权的目录快照。若授权包含新建绑定，将写入 {:?}。",
            directory.path().join(".lntn").join("binding.json"));
    }
    let req = if let Some(delegation_id) = delegation {
        Request::LaunchDelegatedCodex { delegation_id, cwd: cwd.to_string_lossy().into(), env, private_stdin: true, pinned_cwd: self_dispatch, model }
    } else { Request::Launch {
        agent: agent.into(),
        program,
        cwd: cwd.to_string_lossy().into(),
        env,
        model,
        agent_version: version.clone(),
    } };
    let l = call(&req).await?;
    if l["ok"] != Value::Bool(true) {
        return print_reply(l);
    }
    if l["desktop"] == true || l["delegation_result"] == true {
        return print_reply(l);
    }
    let launch_id = l["launch_id"].as_str().context("no launch_id")?.to_string();
    eprintln!(
        "OneX：用 {}{} 启动 {agent}，模型 {}，会话 {}",
        l["program"].as_str().unwrap_or("?"),
        version.map(|v| format!(" ({v})")).unwrap_or_default(),
        l["model"].as_str().unwrap_or(""),
        l["session_id"].as_str().unwrap_or("")
    );
    let mut cmd = std::process::Command::new(l["program"].as_str().context("no program")?);
    cmd.env_clear();
    if !self_dispatch {
        cmd.current_dir(l["cwd"].as_str().context("no cwd")?);
    }
    for a in l["args"].as_array().context("no args")? {
        cmd.arg(a.as_str().context("bad arg")?);
    }
    for (k, v) in l["env"].as_object().context("no env")? {
        cmd.env(k, v.as_str().context("bad env")?);
    }
    let terminal = l["run_dir"].as_str().map(|path| onex_core::run_lock::claim(std::path::Path::new(path))).transpose();
    // Ctrl+C 交给前台的 Agent；这里只等它退出
    let status = match terminal {
        Ok(terminal) => {
            let result = (|| {
                if self_dispatch {
                    // Inherit the terminal's actual working directory, never re-open
                    // a formerly approved path to set the child's cwd.
                    let d = onex_core::directory::Directory::open(&std::env::current_dir()?)?;
                    anyhow::ensure!(d.is_process_cwd()? && l["directory_identity"] == serde_json::to_value(d.identity()?)?,
                        "执行目录或洞天在核验后发生变化");
                }
                run_child(&mut cmd, l["delegation_stdin"].as_str()).with_context(|| format!("启动 {binary} 失败"))
            })();
            drop(terminal);
            result
        }
        Err(error) => Err(error).context("无法保留本次 Agent 启动状态，请重试"),
    };
    let code = status.as_ref().ok().and_then(|s| s.code());
    let done = call(&Request::LaunchDone { launch_id, exit_code: code }).await;
    let status = status?;
    if delegated && status.success() {
        let reply = done.context("无法确认任务终答是否已回传")?;
        if reply["ok"] != true { return print_reply(reply); }
        if reply["delegation_result"] != true { bail!("未收到终答回传确认"); }
    } else if let Err(e) = done {
        eprintln!("OneX：通知 onexd 结束时出错：{e:#}");
    }
    std::process::exit(code.unwrap_or(if status.success() { 0 } else { 1 }));
}

// The private IPC reply is transient. A cave prompt never becomes a process argument or a launch file.
fn run_child(cmd: &mut std::process::Command, input: Option<&str>) -> std::io::Result<std::process::ExitStatus> {
    let Some(input) = input else { return cmd.status() };
    let mut child = cmd.stdin(std::process::Stdio::piped()).spawn()?;
    let result = child.stdin.take().expect("piped child stdin").write_all(input.as_bytes());
    if let Err(error) = result {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    child.wait()
}

/// Unix：`PATH` 按目录找 `name`，要求有可执行位。Windows 没有可执行位的概念，按 `PATHEXT`
/// 逐个后缀试（`claude` 在 Windows 上一般装成 `claude.cmd` 或 `claude.exe`），不带可执行位检查。
#[cfg(unix)]
fn find_on_path(name: &str, path: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    std::env::split_paths(path)
        .filter(|d| d.is_absolute())
        .map(|d| d.join(name))
        .find(|p| std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0))
}

#[cfg(windows)]
fn find_on_path(name: &str, path: &str) -> Option<PathBuf> {
    let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    let exts: Vec<&str> = pathext.split(';').filter(|e| !e.is_empty()).collect();
    std::env::split_paths(path)
        .filter(|d| d.is_absolute())
        .find_map(|d| exts.iter().map(|ext| d.join(format!("{name}{ext}"))).find(|p| p.is_file()))
}

/// Windows 环境变量名大小写不敏感，`std::env::vars()` 收进 `BTreeMap` 之后精确字符串匹配会漏掉
/// 实际存在但大小写不同的键（典型是 `Path` 而不是 `PATH`）。Unix 保持精确匹配，环境变量本身
/// 大小写敏感，不该把 `path` 和 `PATH` 当成同一个变量。
#[cfg(unix)]
fn env_get<'a>(env: &'a BTreeMap<String, String>, key: &str) -> Option<&'a String> {
    env.get(key)
}

#[cfg(windows)]
fn env_get<'a>(env: &'a BTreeMap<String, String>, key: &str) -> Option<&'a String> {
    env.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v)
}

/// The setup process may have started before Git’s installer updated the user PATH.
/// Only augment the Agent launch environment, keeping the current PATH and its Git precedence.
#[cfg(windows)]
fn with_git_for_windows(mut env: BTreeMap<String, String>) -> BTreeMap<String, String> {
    use winreg::RegKey;
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY};

    let path = env_get(&env, "PATH").map(String::as_str).unwrap_or_default();
    let looks_like_git = |dir: &std::path::Path| dir.is_absolute() && dir.join("git.exe").is_file();
    if std::env::split_paths(path).any(|dir| looks_like_git(&dir)) {
        return env;
    }

    let git = [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE].into_iter().find_map(|hive| {
        [KEY_WOW64_64KEY, KEY_WOW64_32KEY].into_iter().find_map(|view| {
            let key = RegKey::predef(hive).open_subkey_with_flags(r"Software\GitForWindows", KEY_READ | view).ok()?;
            let root: String = key.get_value("InstallPath").ok()?;
            let bin = PathBuf::from(root).join("cmd");
            looks_like_git(&bin).then_some(bin)
        })
    });
    let Some(git_dir) = git.and_then(|dir| std::env::join_paths([dir]).ok()) else {
        return env;
    };
    let git_dir = git_dir.to_string_lossy();
    if let Some((_, value)) = env.iter_mut().find(|(key, _)| key.eq_ignore_ascii_case("PATH")) {
        if !value.is_empty() {
            value.push(';');
        }
        value.push_str(&git_dir);
    } else {
        env.insert("PATH".into(), git_dir.into_owned());
    }
    env
}

fn prompt(p: &str) -> Result<String> {
    eprint!("{p}");
    std::io::stderr().flush()?;
    let mut s = String::new();
    if std::io::stdin().lock().read_line(&mut s)? == 0 {
        bail!("输入已结束");
    }
    Ok(s)
}

#[cfg(target_os = "macos")]
fn default_device_name() -> String {
    std::process::Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "OneX Edge".into())
}

/// Windows 没有对应的 `scutil`；机器名就是 `COMPUTERNAME` 环境变量（登录会话一直有效）。
#[cfg(windows)]
fn default_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "OneX Edge".into())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn default_device_name() -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "OneX Edge".into())
}

async fn call(req: &Request) -> Result<Value> {
    let path = socket_path()?;
    let stream = onex_core::transport::connect(&path)
        .await
        .with_context(|| format!("connect {} (is onexd running?)", path.display()))?;
    let (r, mut w) = stream.into_split();
    let mut line = serde_json::to_string(req)?;
    line.push('\n');
    w.write_all(line.as_bytes()).await?;

    let mut reply = String::new();
    BufReader::new(r).read_line(&mut reply).await?;
    serde_json::from_str(&reply).context("bad reply from onexd")
}

async fn cmd_update(agent: &str) -> Result<()> {
    let before = call(&Request::Status).await?;
    let offered = before["managed_agents"].as_array()
        .and_then(|entries| entries.iter().find(|entry| entry["id"] == agent))
        .and_then(|entry| entry["version"].as_str());
    let accepted = call(&Request::Download { agent: agent.to_owned() }).await?;
    if accepted["ok"] != true {
        return print_reply(accepted);
    }
    let version = accepted["version"].as_str().or(offered).context("the daemon did not report the requested version")?;
    tokio::time::timeout(Duration::from_secs(3600), async {
        loop {
            let status = call(&Request::Status).await?;
            let row = status["managed_agents"].as_array()
                .and_then(|entries| entries.iter().find(|entry| entry["id"] == agent))
                .context("Agent is no longer available")?;
            if row["version"] != version { bail!("Agent authorization changed during update"); }
            match row["status"].as_str() {
                Some("cached" | "running") => return print_reply(serde_json::json!({
                    "ok": true, "agent": agent, "version": version,
                })),
                Some("preparing" | "downloading" | "verifying") => tokio::time::sleep(Duration::from_secs(1)).await,
                _ => bail!("Agent update did not complete: {}", row["status"]),
            }
        }
    }).await.context("timed out waiting for the Agent update")?
}

fn print_reply(v: Value) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(&v)?);
    if v["ok"] != Value::Bool(true) {
        std::process::exit(1);
    }
    Ok(())
}

fn socket_path() -> Result<PathBuf> {
    let home = onex_core::ipc::default_home().map_err(anyhow::Error::msg)?;
    Ok(home.join(SOCKET_NAME))
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn delegated_cave_input_goes_to_stdin_without_arguments() {
        let input = "review\n成员摘录";
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.args(["-c", "test \"$#\" -eq 0 && test \"$(wc -c)\" -eq \"$INPUT_LENGTH\""]);
        cmd.env("INPUT_LENGTH", input.len().to_string());
        assert!(super::run_child(&mut cmd, Some(input)).unwrap().success());
        assert!(!cmd.get_args().any(|arg| arg.to_string_lossy().contains(input)));
    }

    use super::*;

    #[test]
    fn cave_status_reports_only_assigned_hosts_and_handles_old_daemons() {
        let mut status = serde_json::json!({"logged_in":true,"managed_agents":[
            {"id":"codex","version":"0.164","cave_capabilities":{
                "read_rules":"configured","call_tools":"unavailable","start_task":"supported",
                "resume_session":"unavailable","append_session":"unavailable"}},
            {"id":"workbuddy","version":"5"}]});
        let report = cave_status(&status);
        assert!(report.contains("codex · 0.164"));
        assert!(report.contains("读取规则  已下发，启动时装配"));
        assert!(report.contains("启动委派任务  宿主支持，执行需派工授权"));
        assert!(!report.contains("workbuddy"));
        status["policy_blocked"] = true.into();
        assert_eq!(cave_status(&status), "等待设备策略同步。");
        let old = serde_json::json!({"logged_in":true,"managed_agents":[{"id":"codex","version":"0.164"}]});
        assert!(cave_status(&old).contains("尚无洞天能力报告"));
    }

    #[test]
    fn each_known_agent_resolves_its_path_binary_name() {
        assert_eq!(agent_binary("claude-code").unwrap(), "claude");
        assert_eq!(agent_binary("codex").unwrap(), "codex");
        assert_eq!(agent_binary("kimi-code").unwrap(), "kimi");
    }

    #[test]
    fn an_unknown_agent_lists_the_valid_choices() {
        let err = agent_binary("gpt-pilot").unwrap_err().to_string();
        assert!(err.contains("gpt-pilot"), "{err}");
        assert!(err.contains("claude-code"), "{err}");
        assert!(err.contains("codex"), "{err}");
        assert!(err.contains("kimi-code"), "{err}");
    }

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn flags_parse_model_and_managed_in_either_order_and_default_to_unmanaged() {
        assert_eq!(parse_run_flags(&args(&[])).unwrap(), (None, false, None));
        assert_eq!(parse_run_flags(&args(&["--managed"])).unwrap(), (None, true, None));
        assert_eq!(parse_run_flags(&args(&["--model", "sonnet"])).unwrap(), (Some("sonnet".into()), false, None));
        assert_eq!(parse_run_flags(&args(&["--managed", "--model", "sonnet"])).unwrap(), (Some("sonnet".into()), true, None));
        assert_eq!(parse_run_flags(&args(&["--model", "sonnet", "--managed"])).unwrap(), (Some("sonnet".into()), true, None));
    }

    #[test]
    fn a_missing_model_value_is_an_error() {
        assert!(parse_run_flags(&args(&["--model"])).is_err());
    }

    #[test]
    fn an_unknown_flag_is_an_error() {
        assert!(parse_run_flags(&args(&["--bogus"])).is_err());
    }

    /// `onex run` 不接受第二个位置参数（agent 名已经单独消费掉）；多出来的裸词按未知参数处理。
    #[test]
    fn a_stray_positional_argument_is_an_error() {
        assert!(parse_run_flags(&args(&["extra"])).is_err());
    }

    #[test]
    fn find_on_path_reports_nothing_for_an_agent_missing_from_an_empty_path() {
        // 真实命令不会放一个空 PATH；这里只验证"找不到"这条路径本身不会 panic 或误报找到。
        assert_eq!(find_on_path("claude", ""), None);
        assert_eq!(find_on_path("codex", ""), None);
        assert_eq!(find_on_path("kimi", ""), None);
    }

    #[cfg(unix)]
    #[test]
    fn find_on_path_finds_an_executable_file_and_skips_non_executable_or_directory_entries() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("onex-cli-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("codex");
        fs::write(&exe, b"#!/bin/sh\n").unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
        let not_exe = dir.join("kimi");
        fs::write(&not_exe, b"no shebang, no exec bit").unwrap();
        let found = find_on_path("codex", &dir.to_string_lossy());
        assert_eq!(found.as_deref(), Some(exe.as_path()));
        assert_eq!(find_on_path("kimi", &dir.to_string_lossy()), None);
        fs::remove_dir_all(&dir).unwrap();
    }
}
