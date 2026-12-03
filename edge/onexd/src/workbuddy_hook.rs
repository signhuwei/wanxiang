//! WorkBuddy's command hook reads one vendor event on stdin. Only its identity
//! fields cross the local control connection.
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use serde::Deserialize;

use crate::workbuddy_turns::{Change, HookEvent};

#[derive(Deserialize)]
struct Policy {
    origin: String,
    config: PathBuf,
    credential: PathBuf,
    #[serde(default, rename = "nativePromptBilling")]
    native_prompt_billing: bool,
}

#[derive(Deserialize)]
struct Event {
    session_id: String,
    generation_id: Option<String>,
    hook_event_name: HookEvent,
    transcript_path: PathBuf,
    cwd: Option<PathBuf>,
}

fn change(policy: &Policy, event: Event) -> Result<Option<Change>> {
    // Windows 5.3.8 reports the native session on UserPromptSubmit, while its
    // model request ID is assigned later.
    if !policy.native_prompt_billing && event.generation_id.is_none() {
        return Ok(None);
    }
    let sid = &event.session_id;
    ensure!(
        !sid.is_empty()
            && sid.len() <= 128
            && sid.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')),
        "invalid native session"
    );
    let projects = policy.config.canonicalize()?.join("projects");
    let wire_projects = crate::desktop_launch::path_text(&projects)?;
    let wire_transcript = crate::desktop_launch::path_text(&event.transcript_path)?;
    let relative = Path::new(&wire_transcript).strip_prefix(Path::new(&wire_projects))?;
    let mut components = relative.components();
    ensure!(
        matches!(components.next(), Some(Component::Normal(_)))
            && matches!(components.next(), Some(Component::Normal(_)))
            && components.next().is_none()
            && event.transcript_path.file_name().and_then(|n| n.to_str()) == Some(&format!("{sid}.jsonl")),
        "transcript is outside the native session"
    );
    // A first prompt can precede creation of the transcript. Validate each
    // existing component without following links outside the managed profile.
    let transcript = projects.join(relative);
    for p in [projects.as_path(), transcript.parent().unwrap(), &transcript] {
        match p.symlink_metadata() {
            Ok(info) => {
                ensure!(!info.file_type().is_symlink() && p.canonicalize()? == p, "invalid transcript location")
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    let source = if let Some(cwd) = event.cwd {
        ensure!(cwd.is_absolute(), "task workspace must be absolute");
        let cwd = cwd.canonicalize()?;
        ensure!(cwd.is_dir(), "task workspace is not a directory");
        let project =
            relative.parent().and_then(|p| p.file_name()).and_then(|p| p.to_str()).context("invalid project")?;
        matches!(event.hook_event_name, HookEvent::UserPromptSubmit)
            .then(|| crate::workbuddy_capture::Source { project: project.to_owned(), cwd })
    } else {
        ensure!(matches!(event.hook_event_name, HookEvent::Stop), "missing workspace");
        None
    };
    Ok(Some(Change {
        native_id: event.session_id,
        generation_id: event.generation_id,
        event: event.hook_event_name,
        source,
    }))
}

pub async fn notify(policy_file: &Path) -> Result<()> {
    let policy: Policy = serde_json::from_slice(&std::fs::read(policy_file)?)?;
    let origin = reqwest::Url::parse(&policy.origin)?;
    ensure!(
        origin.scheme() == "http"
            && origin.host_str() == Some("127.0.0.1")
            && origin.port().is_some()
            && origin.username().is_empty()
            && origin.password().is_none()
            && origin.path() == "/"
            && origin.query().is_none()
            && origin.fragment().is_none(),
        "invalid hook origin"
    );
    let canonical_policy = policy_file.canonicalize()?;
    let canonical_credential = policy.credential.canonicalize()?;
    let path_text = crate::desktop_launch::path_text;
    let policy_path = path_text(policy_file)?;
    // WorkBuddy invokes the Windows hook through Bash with a slash-separated path.
    #[cfg(windows)]
    let policy_path = policy_path.replace('/', "\\");
    ensure!(
        path_text(&canonical_policy)? == policy_path
            && path_text(&canonical_credential)? == path_text(&policy.credential)?
            && canonical_credential.parent() == canonical_policy.parent(),
        "invalid hook credential location"
    );
    let mut input = Vec::new();
    const LIMIT: u64 = 2 * 1024 * 1024;
    std::io::stdin().lock().take(LIMIT + 1).read_to_end(&mut input)?;
    ensure!((input.len() as u64) <= LIMIT, "hook payload exceeded limit");
    let event = serde_json::from_slice(&input).context("invalid native hook fields")?;
    let Some(change) = change(&policy, event).context("invalid native hook source")? else { return Ok(()) };
    let credential = std::fs::read_to_string(&policy.credential)?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(4))
        .build()?;
    let response = client
        .post(origin.join("/v1/onex/workbuddy/turn")?)
        .bearer_auth(credential.trim())
        .json(&change)
        .send()
        .await
        .context("unable to report native turn")?;
    match response.status() {
        reqwest::StatusCode::NO_CONTENT => (),
        reqwest::StatusCode::UNPROCESSABLE_ENTITY => anyhow::bail!("invalid native turn fields"),
        reqwest::StatusCode::FORBIDDEN => anyhow::bail!("native turn registration refused"),
        _ => anyhow::bail!("native turn endpoint unavailable"),
    }
    Ok(())
}
