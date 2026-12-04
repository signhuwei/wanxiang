//! Relate the vendor's authenticated, native turn evidence to model requests.
//! Only the runtime that verifies the native SID and original journal may admit a turn.
use std::collections::{HashMap, hash_map::Entry};
use std::sync::Mutex;

use crate::state::LaunchBinding;

#[derive(serde::Deserialize, serde::Serialize)]
pub(crate) enum HookEvent {
    UserPromptSubmit,
    Stop,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Change {
    pub native_id: String,
    pub generation_id: Option<String>,
    pub event: HookEvent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<crate::workbuddy_capture::Source>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NativeTask {
    native_id: String,
    source: crate::workbuddy_capture::Source,
}

fn control(headers: &axum::http::HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(axum::http::header::AUTHORIZATION).iter();
    let token = values.next()?.to_str().ok()?.strip_prefix("Bearer ")?;
    (!token.is_empty() && values.next().is_none()).then_some(token)
}

pub(crate) async fn session(
    axum::extract::State(router): axum::extract::State<std::sync::Arc<crate::router::Router>>,
    headers: axum::http::HeaderMap,
    axum::Json(task): axum::Json<NativeTask>,
) -> Result<axum::Json<serde_json::Value>, axum::http::StatusCode> {
    use axum::http::StatusCode;
    let control = control(&headers).ok_or(StatusCode::UNAUTHORIZED)?;
    if router.state.workbuddy_turns.uses_native_prompts(control) != Some(false)
        || !router.state.desktop_sessions.register_workbuddy_source(control, &task.native_id, task.source).await
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let token = router.state.workbuddy_turns.bind_task(control, &task.native_id).ok_or(StatusCode::FORBIDDEN)?;
    Ok(axum::Json(serde_json::json!({"model_token":token})))
}

pub(crate) async fn observe(
    axum::extract::State(router): axum::extract::State<std::sync::Arc<crate::router::Router>>,
    headers: axum::http::HeaderMap,
    axum::Json(change): axum::Json<Change>,
) -> axum::http::StatusCode {
    use axum::http::StatusCode;
    let Some(control) = control(&headers) else { tracing::warn!(reason="missing_control", "WorkBuddy hook rejected"); return StatusCode::UNAUTHORIZED };
    let turns = &router.state.workbuddy_turns;
    let Some(native_prompts) = turns.uses_native_prompts(control) else { tracing::warn!(reason="launch_not_registered", "WorkBuddy hook rejected"); return StatusCode::FORBIDDEN };
    let generation = change.generation_id.as_deref();
    let accepted = match change.event {
        HookEvent::UserPromptSubmit => {
            let Some(source) = change.source else { return StatusCode::UNPROCESSABLE_ENTITY };
            if !native_prompts && !generation.is_some_and(generation_id) {
                tracing::warn!(reason="generation_format", length=generation.map(str::len), "WorkBuddy hook rejected");
                return StatusCode::UNPROCESSABLE_ENTITY;
            }
            if !router.state.desktop_sessions.register_workbuddy_source(control, &change.native_id, source).await {
                tracing::warn!(reason="source_registration", "WorkBuddy hook rejected");
                return StatusCode::FORBIDDEN;
            }
            if native_prompts {
                turns.open_prompt(control, &change.native_id)
            } else {
                generation.is_some_and(|id| turns.admit(control, &change.native_id, id))
            }
        }
        HookEvent::Stop if native_prompts => turns.close_prompt(control, &change.native_id),
        HookEvent::Stop => generation.is_some_and(|id| turns.finish(control, &change.native_id, id)),
    };
    if !accepted { tracing::warn!(reason="turn_state", "WorkBuddy hook rejected"); }
    if accepted { StatusCode::NO_CONTENT } else { StatusCode::FORBIDDEN }
}

#[derive(Default)]
pub struct Turns(Mutex<HashMap<String, Launch>>);

#[derive(Clone, Copy)]
pub(crate) enum ModelBinding {
    Sidecar,
    NativePrompt,
}

impl ModelBinding {
    pub(crate) fn desktop(release_sha256: &str) -> Self {
        // The 5.11.3 Apple Silicon client uses the native prompt hook and custom model configuration.
        if cfg!(windows) || release_sha256 == "f3b99997b0aebfe22af4f8c0070b37946b9f839b51cf9510eb6a97c9e45aa639" {
            Self::NativePrompt
        } else {
            Self::Sidecar
        }
    }
}

struct Launch {
    model_bearer: String,
    device: String,
    release: String,
    model: String,
    choices: Vec<String>,
    // An ended or conflicting generation stays closed for the lifetime of the credential.
    turns: HashMap<String, Turn>,
    tasks: HashMap<String, String>,
    // On Windows a verified Hook opens a prompt before the first model call.
    // None in the map means its first authenticated model call has yet to arrive.
    native_prompts: Option<HashMap<String, Option<String>>>,
}

enum Turn {
    Active(String),
    Ended(String),
    Conflicted,
}

fn generation_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    // Vendor turn IDs are opaque; ownership is established by the authenticated Hook.
    bytes.len() == 32
        && bytes.iter().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
}

impl Turns {
    pub(crate) fn start(
        &self,
        control: &str,
        bearer: &str,
        device: &str,
        release: &str,
        model: &str,
        binding: ModelBinding,
    ) -> bool {
        if control.is_empty()
            || bearer.is_empty()
            || control == bearer
            || device.is_empty()
            || release.is_empty()
            || model.is_empty()
        {
            return false;
        }
        let mut launches = self.0.lock().unwrap();
        if launches.contains_key(control)
            || launches.contains_key(bearer)
            || launches.values().any(|launch| launch.model_bearer == control || launch.model_bearer == bearer)
        {
            return false;
        }
        launches.insert(
            control.into(),
            Launch {
                model_bearer: bearer.into(),
                device: device.into(),
                release: release.into(),
                model: model.into(),
                choices: vec![model.into()],
                turns: HashMap::new(),
                tasks: HashMap::new(),
                native_prompts: matches!(binding, ModelBinding::NativePrompt).then(HashMap::new),
            },
        );
        true
    }

    pub(crate) fn set_choices(&self, control: &str, choices: &[String]) {
        if let Some(launch) = self.0.lock().unwrap().get_mut(control) {
            launch.choices.extend(choices.iter().cloned());
            launch.choices.sort();
            launch.choices.dedup();
        }
    }

    pub(crate) fn is_native_model_bearer(&self, bearer: &str) -> bool {
        self.0.lock().unwrap().values().any(|launch| launch.native_prompts.is_some() && launch.model_bearer == bearer)
    }

    fn uses_native_prompts(&self, control: &str) -> Option<bool> {
        self.0.lock().unwrap().get(control).map(|launch| launch.native_prompts.is_some())
    }

    fn open_prompt(&self, control: &str, native: &str) -> bool {
        let mut launches = self.0.lock().unwrap();
        let Some(launch) = launches.get_mut(control) else { return false };
        let Some(prompts) = launch.native_prompts.as_mut() else { return false };
        if prompts.len() >= 4096 && !prompts.contains_key(native) {
            return false;
        }
        // A new submit replaces a prompt even if its sidecar missed Stop.
        if let Some(Some(generation)) = prompts.insert(native.to_owned(), None) {
            launch.turns.insert(generation, Turn::Ended(native.into()));
        }
        true
    }

    fn close_prompt(&self, control: &str, native: &str) -> bool {
        let mut launches = self.0.lock().unwrap();
        let Some(launch) = launches.get_mut(control) else { return false };
        let Some(prompts) = launch.native_prompts.as_mut() else { return false };
        if let Some(Some(generation)) = prompts.remove(native) {
            launch.turns.insert(generation, Turn::Ended(native.into()));
        }
        true
    }

    /// Call after validating the original managed Hook or matched native journal evidence.
    pub(crate) fn admit(&self, control: &str, native_sid: &str, generation: &str) -> bool {
        if !generation_id(generation)
            || native_sid.is_empty()
            || native_sid.len() > 128
            || !native_sid.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return false;
        }
        let mut launches = self.0.lock().unwrap();
        let Some(launch) = launches.get_mut(control) else { return false };
        if launch.turns.len() >= 65536 && !launch.turns.contains_key(generation) {
            return false;
        }
        match launch.turns.entry(generation.to_owned()) {
            Entry::Vacant(slot) => {
                slot.insert(Turn::Active(native_sid.to_owned()));
                true
            }
            Entry::Occupied(mut slot) => match slot.get() {
                Turn::Active(owner) if owner == native_sid => true,
                Turn::Active(_) => {
                    slot.insert(Turn::Conflicted);
                    false
                }
                _ => false,
            },
        }
    }

    pub(crate) fn finish(&self, control: &str, native_sid: &str, generation: &str) -> bool {
        let mut launches = self.0.lock().unwrap();
        let Some(launch) = launches.get_mut(control) else { return false };
        let Some(slot) = launch.turns.get_mut(generation) else {
            // A sidecar may report a completion ID other than its submit ID.
            // Stop is a cleanup signal, not a grant: retire this registered task's
            // active turns and do not insert or authorize the reported ID.
            if !launch.tasks.values().any(|owner| owner == native_sid) { return false; }
            for slot in launch.turns.values_mut() {
                if matches!(slot, Turn::Active(owner) if owner == native_sid) {
                    *slot = Turn::Ended(native_sid.to_owned());
                }
            }
            return true;
        };
        match slot {
            Turn::Active(owner) if owner == native_sid => {
                *slot = Turn::Ended(native_sid.to_owned());
                true
            }
            Turn::Ended(owner) => owner == native_sid,
            _ => false,
        }
    }

    // OneX assigns this token only to the native sidecar that owns this task.
    // Reopening it within this launch must return the same credential.
    fn bind_task(&self, control: &str, native: &str) -> Option<String> {
        let mut launches = self.0.lock().unwrap();
        let launch = launches.get_mut(control)?;
        if launch.native_prompts.is_some() {
            return None;
        }
        if let Some((key, _)) = launch.tasks.iter().find(|(_, sid)| *sid == native) {
            return Some(key.clone());
        }
        if launch.tasks.len() >= 4096 {
            return None;
        }
        let key = crate::id::token();
        launch.tasks.insert(key.clone(), native.to_owned());
        Some(key)
    }

    pub(crate) fn resolve(
        &self,
        bearer: &str,
        generation: Option<&str>,
        native: Option<&str>,
    ) -> Option<LaunchBinding> {
        self.resolve_selected(bearer, generation, native, None)
    }

    pub(crate) fn resolve_selected(&self, bearer: &str, generation: Option<&str>, native: Option<&str>, requested: Option<&str>) -> Option<LaunchBinding> {
        let mut launches = self.0.lock().unwrap();
        let (launch, sid) = launches.values_mut().find_map(|launch| {
            if let Some(prompts) = launch.native_prompts.as_mut() {
                if launch.model_bearer != bearer {
                    return None;
                }
                let sid = native?;
                let generation = generation.filter(|id| {
                    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })?;
                let prompt = prompts.get_mut(sid)?;
                if let Some(known) = prompt {
                    if known != generation {
                        return None;
                    }
                } else {
                    if launch.turns.len() >= 65536 || launch.turns.contains_key(generation) {
                        return None;
                    }
                    launch.turns.insert(generation.into(), Turn::Active(sid.into()));
                    *prompt = Some(generation.into());
                }
                return Some((&*launch, sid));
            }
            if let Some(sid) = launch.tasks.get(bearer) {
                if let Some(turn) = generation.and_then(|id| launch.turns.get(id))
                    && !matches!(turn, Turn::Active(owner) if owner == sid)
                {
                    return None;
                }
                return Some((&*launch, sid.as_str()));
            }
            let generation = generation.filter(|id| generation_id(id))?;
            if launch.model_bearer != bearer {
                return None;
            }
            match launch.turns.get(generation)? {
                Turn::Active(sid) => Some((&*launch, sid.as_str())),
                _ => None,
            }
        })?;
        Some(LaunchBinding {
            delegation: None,
            session_id: crate::native_capture::session_id(&launch.device, "workbuddy", sid),
            agent: "workbuddy".into(),
            release_id: Some(launch.release.clone()),
            // Unknown choices retain the default claim, so the request/model check rejects them.
            approved_model: Some(requested.and_then(|m| m.strip_prefix("custom-local:").or(Some(m)))
                .filter(|m| launch.choices.iter().any(|choice| choice == m))
                .unwrap_or(&launch.model).to_owned()),
            first_native_session: None,
        })
    }

    pub(crate) fn stop(&self, control: &str) {
        self.0.lock().unwrap().remove(control);
    }
    pub(crate) fn clear(&self) {
        self.0.lock().unwrap().clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0198a1b2c3d47e5f8a9b0c1d2e3f4a5b";
    const B: &str = "0198a1b2c3d47e5f8a9b0c1d2e3f4a5c";

    #[test]
    fn unmatched_stop_closes_only_the_registered_task_and_never_grants_a_turn() {
        let state = Turns::default();
        assert!(state.start("control", "bearer", "device", "release", "model", ModelBinding::Sidecar));
        state.bind_task("control", "one").unwrap();
        state.bind_task("control", "two").unwrap();
        assert!(state.admit("control", "one", A));
        assert!(state.admit("control", "two", B));
        let completion = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        assert!(!state.finish("control", "unknown", completion));
        assert!(!state.finish("wrong", "one", completion));
        assert!(!state.finish("control", "one", B));
        assert!(state.finish("control", "one", completion));
        assert!(state.finish("control", "one", completion));
        assert!(state.resolve("bearer", Some(completion), None).is_none());
        assert!(state.resolve("bearer", Some(A), None).is_none());
        assert!(state.resolve("bearer", Some(B), None).is_some());
        assert!(!state.admit("control", "one", A));
    }

    #[test]
    fn consecutive_turns_accept_opaque_hex_ids_without_reopening_finished_generations() {
        let state = Turns::default();
        let opaque = "8bf72b23d8754227a870a39cc91ddfe7";
        let other = "aaaaaaaaaaaaaaaa0aaaaaaaaaaaaaaa";
        assert!(generation_id(other));
        assert!(!generation_id(&opaque[..31]));
        assert!(!generation_id(&opaque.to_uppercase()));
        assert!(!generation_id("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"));
        assert!(state.start("control", "bearer", "device", "release", "allowed", ModelBinding::Sidecar));
        assert!(state.admit("control", "task", A));
        let first = state.resolve("bearer", Some(A), None).unwrap();
        assert!(state.finish("control", "task", A));
        assert!(!state.admit("control", "task", A));
        assert!(state.admit("control", "task", opaque));
        let second = state.resolve("bearer", Some(opaque), None).unwrap();
        assert_eq!(first.session_id, second.session_id);
        assert!(state.resolve("bearer", Some(A), None).is_none());
        assert!(state.finish("control", "task", opaque));
    }

    #[test]
    fn two_native_tasks_share_a_provider_profile_but_keep_distinct_turns() {
        let state = Turns::default();
        assert!(state.start("hook", "model-key", "device", "release", "allowed", ModelBinding::Sidecar));
        assert!(!state.admit("model-key", "task-A", A));
        assert!(state.admit("hook", "task-A", A));
        assert!(state.admit("hook", "task-B", B));
        let first = state.resolve("model-key", Some(A), None).unwrap();
        let second = state.resolve("model-key", Some(B), None).unwrap();
        assert_ne!(first.session_id, second.session_id);
        assert_eq!(state.resolve("model-key", Some(A), None).unwrap().session_id, first.session_id);
        assert!(state.resolve("hook", Some(A), None).is_none());
        assert!(state.resolve("model-key", Some(""), None).is_none());
        assert!(state.admit("hook", "task-A", A)); // repeated delivery of the same authenticated Hook
        assert!(state.finish("hook", "task-A", A));
        assert!(state.finish("hook", "task-A", A));
        assert!(!state.finish("hook", "task-B", A));
        assert!(state.resolve("model-key", Some(A), None).is_none());
        assert!(!state.admit("hook", "task-A", A));
        assert_eq!(second.approved_model.as_deref(), Some("allowed"));
        assert_eq!(second.release_id.as_deref(), Some("release"));
        state.stop("hook");
        assert!(state.resolve("model-key", Some(B), None).is_none());
    }

    #[test]
    fn a_conflicting_native_owner_quarantines_the_turn_only_in_its_launch() {
        let state = Turns::default();
        assert!(state.start("a-control", "a-key", "device-a", "release", "allowed", ModelBinding::Sidecar));
        assert!(state.start("b-control", "b-key", "device-b", "release", "allowed", ModelBinding::Sidecar));
        assert!(!state.start("b-key", "other", "device", "release", "allowed", ModelBinding::Sidecar));
        assert!(state.admit("a-control", "task-A", A));
        assert!(state.admit("b-control", "task-A", A));
        assert!(!state.admit("a-control", "task-B", A));
        assert!(state.resolve("a-key", Some(A), None).is_none());
        assert!(state.resolve("b-key", Some(A), None).is_some());
        assert!(!state.admit("b-control", "../bad", B));
        assert!(!state.admit("b-control", "task-A", &A.to_uppercase()));
        state.clear();
        assert!(state.resolve("b-key", Some(A), None).is_none());
    }
}
