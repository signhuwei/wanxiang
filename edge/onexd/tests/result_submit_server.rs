//! D1/D2 against the production S7 HTTP route in a local Server process.
//!
//! With Bun and the Server dependencies installed, run from the repository root:
//! `cargo test --manifest-path edge/Cargo.toml -p onexd --test result_submit_server -- --ignored`
//! Set `ONEX_SUBMIT_SERVER_ROOT` to the repository containing S7 when it lives in another worktree.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use onex_core::submit_identity::SubmitIdentity;
use reqwest::{Client, Response, StatusCode};
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    time::timeout,
};

const TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Deserialize)]
struct ServerInfo {
    port: u16,
    device_token: String,
    command_id: String,
    session_id: String,
    material_id: String,
    tenant_db: PathBuf,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
struct Receipt {
    receipt_id: String,
    delivery_id: String,
    accepted: bool,
}

struct Fixture {
    _child: Child,
    _dir: tempfile::TempDir,
    info: ServerInfo,
    http: Client,
}

impl Fixture {
    async fn start() -> Self {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let root =
            std::env::var_os("ONEX_SUBMIT_SERVER_ROOT").map(PathBuf::from).unwrap_or_else(|| manifest.join("../.."));
        assert!(
            root.join("server/src/result-submit.ts").is_file(),
            "Set ONEX_SUBMIT_SERVER_ROOT to a repository containing S7"
        );
        let dir = tempfile::tempdir().unwrap();
        let mut child = Command::new("bun")
            .arg("--no-env-file")
            .arg(manifest.join("../tests/fixtures/result-submit-server.ts"))
            .arg(root)
            .arg(dir.path())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("start the S7 Server fixture with Bun");
        let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
        let ready = timeout(TIMEOUT, stdout.next_line())
            .await
            .expect("S7 Server startup timed out")
            .unwrap()
            .expect("S7 Server exited before reporting readiness");
        let info = serde_json::from_str(&ready).expect("parse S7 Server readiness JSON");
        let http =
            Client::builder().no_proxy().timeout(TIMEOUT).redirect(reqwest::redirect::Policy::none()).build().unwrap();
        Self { _child: child, _dir: dir, info, http }
    }

    async fn submit(&self, key: &str, revision: u64, summary: &str) -> Response {
        let manifest = json!({"attachments": [], "summary": summary});
        let content_hash = format!("{:x}", Sha256::digest(serde_json::to_vec(&manifest).unwrap()));
        let identity = SubmitIdentity::new(key.into(), revision, content_hash);
        self.http
            .post(format!("http://127.0.0.1:{}/internal/result_submit", self.info.port))
            .bearer_auth(&self.info.device_token)
            .json(&json!({
                "command_id": self.info.command_id,
                "session_id": self.info.session_id,
                "material_id": self.info.material_id,
                "submit_key": identity.submit_key,
                "deliverable_revision": identity.deliverable_revision,
                "content_hash": identity.content_hash,
                "summary": summary,
                "attachments": [],
            }))
            .send()
            .await
            .unwrap()
    }

    fn db(&self) -> Connection {
        Connection::open_with_flags(&self.info.tenant_db, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap()
    }

    fn deliveries(&self) -> Vec<(String, u64, Value)> {
        let db = self.db();
        let mut stmt = db
            .prepare(
                "SELECT id, revision, manifest_json FROM material_deliveries WHERE material_id = ? ORDER BY revision",
            )
            .unwrap();
        stmt.query_map([&self.info.material_id], |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, String>(2)?)))
            .unwrap()
            .map(|row| {
                let (id, revision, manifest) = row.unwrap();
                (id, revision, serde_json::from_str(&manifest).unwrap())
            })
            .collect()
    }

    fn bindings(&self) -> Vec<(String, String, String)> {
        let db = self.db();
        let mut stmt = db
            .prepare(
                "SELECT submit_key, receipt_id, delivery_id FROM bus_result_submissions
             WHERE command_id = ? AND session_id = ? ORDER BY submit_key",
            )
            .unwrap();
        stmt.query_map([&self.info.command_id, &self.info.session_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .unwrap()
        .map(Result::unwrap)
        .collect()
    }
}

async fn accepted(response: Response) -> Receipt {
    let status = response.status();
    let body = response.json::<Value>().await.unwrap();
    assert_eq!(status, StatusCode::OK, "{body}");
    let receipt: Receipt = serde_json::from_value(body).unwrap();
    assert!(receipt.accepted && receipt.receipt_id.starts_with("rct_") && receipt.delivery_id.starts_with("del_"));
    receipt
}

async fn conflict(response: Response, reason: &str) {
    let status = response.status();
    let body = response.json::<Value>().await.unwrap();
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "conflict");
    assert_eq!(body["error"]["detail"]["reason"], reason);
}

#[tokio::test]
#[ignore = "requires Bun and the real S7 Server dependencies"]
async fn submit_identity_d1_http_retry_keeps_one_delivery() {
    let server = Fixture::start().await;
    let summary = "Original result";
    let key = "sbk_d1";
    let first = server.submit(key, 1, summary).await;
    assert_eq!(first.status(), StatusCode::OK);
    // Simulate losing the response body. Recover the original IDs independently from the database.
    drop(first);
    let before = server.bindings();
    assert_eq!(before.len(), 1);
    let replay = accepted(server.submit(key, 1, summary).await).await;
    assert_eq!(before, [(key.into(), replay.receipt_id, replay.delivery_id.clone())]);
    assert_eq!(server.bindings(), before);
    assert_eq!(server.deliveries(), [(replay.delivery_id, 1, json!({"attachments": [], "summary": summary}))]);
}

#[tokio::test]
#[ignore = "requires Bun and the real S7 Server dependencies"]
async fn submit_identity_d2_http_conflict_preserves_first_version() {
    let server = Fixture::start().await;
    let summary = "Original result";
    let changed = "Amended result";
    let first = accepted(server.submit("sbk_d2_v1", 1, summary).await).await;
    let original = (first.delivery_id.clone(), 1, json!({"attachments": [], "summary": summary}));
    assert_eq!(server.deliveries(), [original.clone()]);
    let before = server.bindings();
    conflict(server.submit("sbk_d2_v1", 1, changed).await, "duplicate_content").await;
    conflict(server.submit("sbk_d2_v2", 1, changed).await, "already_submitted").await;
    assert_eq!(server.deliveries(), [original.clone()]);
    assert_eq!(server.bindings(), before);

    let second = accepted(server.submit("sbk_d2_v2", 2, changed).await).await;
    assert_ne!(first.receipt_id, second.receipt_id);
    assert_ne!(first.delivery_id, second.delivery_id);
    assert_eq!(accepted(server.submit("sbk_d2_alias", 1, summary).await).await, first);
    assert_eq!(accepted(server.submit("sbk_d2_alias", 1, summary).await).await, first);
    assert_eq!(
        server.deliveries(),
        [original, (second.delivery_id.clone(), 2, json!({"attachments": [], "summary": changed}))]
    );
    assert_eq!(
        server.bindings(),
        [
            ("sbk_d2_alias".into(), first.receipt_id.clone(), first.delivery_id.clone()),
            ("sbk_d2_v1".into(), first.receipt_id, first.delivery_id),
            ("sbk_d2_v2".into(), second.receipt_id, second.delivery_id),
        ]
    );
}
