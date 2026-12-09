//! C3 over the authenticated Edge WebSocket, against the local production Server.
//!
//! With Bun and Server dependencies installed:
//! `cargo test --manifest-path edge/Cargo.toml -p onexd --test instance_recovery_server -- --ignored`
//! Set `ONEX_C3_SERVER_ROOT` when the C3 Server code is in another worktree.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use onex_core::bus_inbox::InstanceStatus;
use onexd::{
    outbox::Outbox,
    state::State,
    ws::{self, WsOptions},
};
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

const TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Deserialize)]
struct ServerInfo {
    port: u16,
    device_token: String,
    device_id: String,
    command_id: String,
    generation: u64,
    tenant_db: PathBuf,
}

struct Server {
    _child: Child,
    _dir: tempfile::TempDir,
    info: ServerInfo,
}

impl Server {
    async fn start(scenario: &str) -> Self {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let root = std::env::var_os("ONEX_C3_SERVER_ROOT").map(PathBuf::from).unwrap_or_else(|| manifest.join("../.."));
        assert!(
            root.join("server/src/bus-instance-recovery.ts").is_file(),
            "Set ONEX_C3_SERVER_ROOT to a repository containing C3"
        );
        let dir = tempfile::tempdir().unwrap();
        let mut child = Command::new("bun")
            .arg("--no-env-file")
            .arg(manifest.join("../tests/fixtures/instance-recovery-server.ts"))
            .arg(root)
            .arg(dir.path())
            .arg(scenario)
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("start the C3 Server fixture with Bun");
        let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
        let ready = timeout(TIMEOUT, stdout.next_line())
            .await
            .expect("C3 Server startup timed out")
            .unwrap()
            .expect("C3 Server exited before reporting readiness");
        let info = serde_json::from_str(&ready).expect("parse C3 Server readiness JSON");
        Self { _child: child, _dir: dir, info }
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Delivery {
    id: String,
    stage: String,
    attempt_outcome: String,
    uncertain_reason: Option<String>,
    sent_at: Option<String>,
}

fn start_edge(info: &ServerInfo, outbox: Arc<Outbox>) -> (CancellationToken, tokio::task::JoinHandle<()>) {
    let state = Arc::new(State { expected_device_id: Some(info.device_id.clone()).into(), ..State::default() });
    state.replace_token(Some(info.device_token.clone()));
    let opts = WsOptions::new(format!("ws://127.0.0.1:{}/v1/edge/ws", info.port))
        .with_bus_recovery_for_isolated_test()
        .unwrap();
    let cancel = CancellationToken::new();
    let task = tokio::spawn(ws::run(opts, state, outbox, cancel.clone()));
    (cancel, task)
}

async fn wait_until<T>(mut read: impl FnMut() -> Option<T>) -> T {
    timeout(TIMEOUT, async {
        loop {
            if let Some(value) = read() {
                return value;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("Server did not persist the Edge response")
}

async fn verify_recovery(local: Option<(u64, InstanceStatus)>, expected: &str) {
    let server = Server::start("recovery").await;
    let info = &server.info;
    let db = Connection::open_with_flags(&info.tenant_db, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let deliveries = || {
        let mut stmt = db
            .prepare("SELECT id,stage,attempt_outcome,uncertain_reason,sent_at FROM bus_deliveries WHERE command_id=?")
            .unwrap();
        stmt.query_map([&info.command_id], |row| {
            Ok(Delivery {
                id: row.get(0)?,
                stage: row.get(1)?,
                attempt_outcome: row.get(2)?,
                uncertain_reason: row.get(3)?,
                sent_at: row.get(4)?,
            })
        })
        .unwrap()
        .map(Result::unwrap)
        .collect::<Vec<_>>()
    };
    let cursors = || {
        db.query_row(
            "SELECT last_assigned_seq,last_resolved_seq FROM bus_streams WHERE device_id=?",
            [&info.device_id],
            |row| Ok((row.get::<_, u64>(0)?, row.get::<_, u64>(1)?)),
        )
        .unwrap()
    };
    let mut before = deliveries();
    assert_eq!(before.len(), 1);
    assert_eq!(before[0].stage, "edge_received");
    assert_eq!(cursors(), (1, 0));
    let delivery_id = before[0].id.clone();
    let recovery_status = || {
        db.query_row(
            "SELECT status FROM bus_instance_recoveries WHERE delivery_id=? AND generation=?",
            (&delivery_id, info.generation),
            |row| row.get::<_, String>(0),
        )
        .unwrap()
    };
    assert_eq!(recovery_status(), "pending");

    let edge_dir = tempfile::tempdir().unwrap();
    let db_path = edge_dir.path().join("outbox.sqlite");
    if let Some((generation, status)) = local {
        Outbox::open(&db_path).unwrap().record_instance(&info.command_id, generation, "ins_c3", status).unwrap();
    }
    // Reopen the Edge store as a fresh daemon would after losing the launch receipt.
    let outbox = Arc::new(Outbox::open(&db_path).unwrap());
    let (cancel, task) = start_edge(info, outbox.clone());
    let status = wait_until(|| {
        let status = recovery_status();
        (status != "pending").then_some(status)
    })
    .await;
    cancel.cancel();
    timeout(TIMEOUT, task).await.unwrap().unwrap();
    assert_eq!(status, expected);
    if expected == "uncertain" {
        before[0].attempt_outcome = "uncertain".into();
        // Distinguish a real not_found reply from a dropped reply or timeout.
        before[0].uncertain_reason = Some("instance_not_found".into());
    }
    assert_eq!(deliveries(), before, "query must preserve the original delivery and stage");
    assert_eq!(cursors(), (1, 0));
    let receipts: u64 = db.query_row("SELECT count(*) FROM bus_receipts", [], |row| row.get(0)).unwrap();
    assert_eq!(receipts, 0);
    assert_eq!(outbox.last_seq(), 0);
}

#[tokio::test]
#[ignore = "requires Bun and the real C3 Server dependencies"]
async fn c3_query_returns_persisted_starting_and_running() {
    verify_recovery(Some((7, InstanceStatus::Starting)), "starting").await;
    verify_recovery(Some((7, InstanceStatus::Running)), "running").await;
}

#[tokio::test]
#[ignore = "requires Bun and the real C3 Server dependencies"]
async fn c3_query_not_found_records_uncertain_without_redelivery() {
    verify_recovery(None, "uncertain").await;
    verify_recovery(Some((6, InstanceStatus::Running)), "uncertain").await;
}

#[tokio::test]
#[ignore = "requires Bun and the real C3 Server dependencies"]
async fn bus_delivery_ack_roundtrips_server_frame_and_delivery_ids() {
    use onex_core::bus_inbox::InboxState;

    let server = Server::start("delivery").await;
    let info = &server.info;
    let db = Connection::open_with_flags(&info.tenant_db, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let delivery_id: String =
        db.query_row("SELECT id FROM bus_deliveries WHERE command_id=?", [&info.command_id], |r| r.get(0)).unwrap();
    let edge_dir = tempfile::tempdir().unwrap();
    let outbox = Arc::new(Outbox::open(&edge_dir.path().join("outbox.sqlite")).unwrap());
    let (cancel, task) = start_edge(info, outbox.clone());
    wait_until(|| {
        let result: (String, Option<String>) = db
            .query_row("SELECT stage,acked_at FROM bus_deliveries WHERE id=?", [&delivery_id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        (result.0 == "edge_received" && result.1.is_some()).then_some(())
    })
    .await;
    cancel.cancel();
    timeout(TIMEOUT, task).await.unwrap().unwrap();

    // Server validates re against the issued frame ID and digest against this frame's tdl_ IDs.
    let saved = outbox.cursor(&format!("bus_inbox:{}", info.device_id)).unwrap().unwrap();
    let inbox: InboxState = serde_json::from_value(saved).unwrap();
    assert_eq!(inbox.acked_seq, 1);
    assert_eq!(inbox.get_command(1).unwrap().target_delivery_id, delivery_id);
    let cursors: (u64, u64) = db
        .query_row("SELECT acked_seq,last_resolved_seq FROM bus_streams WHERE device_id=?", [&info.device_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(cursors, (1, 0));
    let receipts: u64 = db.query_row("SELECT count(*) FROM bus_receipts", [], |r| r.get(0)).unwrap();
    assert_eq!(receipts, 0);
    assert_eq!(outbox.last_seq(), 0);
}
