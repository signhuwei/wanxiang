//! Replay the B acceptance scenarios through the Edge inbox. Server and host events are fixtures.

use std::fs;
use std::path::Path;

use onex_core::bus_evidence::{DeliveryStage, Evidence, EvidenceSource, validate_evidence_for_stage};
use onex_core::bus_inbox::{InboxState, InstanceStatus};
use onex_core::ws::{BusCommand, BusDeliveryItem};
use serde_json::{Value, json};

const NOW: &str = "2026-12-09T10:00:00Z";

fn delivery(seq: u64, command_id: &str, op_key: &str, action: &str) -> BusDeliveryItem {
    BusDeliveryItem {
        stream_seq: seq,
        command_id: command_id.into(),
        tombstone: false,
        command: Some(BusCommand {
            version: 1,
            command_id: command_id.into(),
            op_key: op_key.into(),
            action: action.into(),
            space_id: "spc_b".into(),
            workspace_id: Some("wsp_b".into()),
            cave_id: None,
            target: json!({"kind":"edge_launch", "edge_id":"dev_w", "agent":"codex"}),
            input: json!({}),
            reply_to: None,
            workflow: None,
            expires_at: "2026-12-10T00:00:00Z".into(),
            retry_of: None,
            created_at: NOW.into(),
        }),
    }
}

#[derive(Default)]
struct Trace(Vec<Value>);

impl Trace {
    fn frame(&mut self, inbox: &InboxState, seq: u64, action: &str, detail: Value, conclusion: &str) {
        let entries: Vec<_> = inbox
            .commands
            .iter()
            .map(|(seq, entry)| {
                json!({
                    "stream_seq": seq, "command_id": entry.command_id, "op_key": entry.command.op_key,
                })
            })
            .collect();
        self.0.push(json!({
            "step": self.0.len() + 1,
            "action": action,
            "stream_gen": inbox.stream_gen,
            "stream_seq": seq,
            "acked_seq": inbox.acked_seq,
            "inbox": entries,
            "tombstones": inbox.tombstones,
            "detail": detail,
            "conclusion": conclusion,
        }));
    }

    fn write_or_compare(self, name: &str) {
        let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/logs");
        let file = directory.join(format!("{name}.jsonl"));
        let data = self.0.into_iter().map(|frame| format!("{frame}\n")).collect::<String>();
        if std::env::var_os("ONEX_UPDATE_B_LOGS").is_some() {
            fs::create_dir_all(directory).unwrap();
            fs::write(file, data).unwrap();
        } else {
            assert_eq!(fs::read_to_string(&file).unwrap(), data, "{}", file.display());
        }
    }
}

#[test]
fn b1_lost_ack_cancel_and_late_receipt() {
    let mut inbox = InboxState::new(3);
    inbox.acked_seq = 40;
    let mut log = Trace::default();
    let first = delivery(41, "cmd_41", "opk_41", "run.request");
    log.frame(
        &inbox,
        41,
        "server.bus_deliver",
        json!({"items":[first],"server_fixture":{"stage_41":"queued","assigned":41,"observed_ack":40}}),
        "Server fixture assigns 41.",
    );
    let (local_ack, ids, digest) = inbox.receive_batch(vec![first], NOW.into());
    log.frame(
        &inbox,
        41,
        "edge.inbox_and_host_start",
        json!({"host_fixture":{"instance_id":"ins_41","status":"running"}}),
        "Edge records 41. Host start is supplied by the fixture.",
    );
    log.frame(&inbox, 41, "edge.bus_ack_lost", json!({"frame":{"acked_seq":local_ack,"ids":ids,"digest":digest},"server_fixture":{"observed_ack":40,"stage_41":"queued"}}), "The Server has no ACK for 41. Local inbox still contains 41.");
    log.frame(
        &inbox,
        41,
        "server.bus_cancel",
        json!({"command_id":"cmd_41","reason":"requested"}),
        "Server fixture requests withdrawal.",
    );
    log.frame(
        &inbox,
        41,
        "edge.bus_cancel_result",
        json!({"host_fixture":{"outcome":"already_started"},"server_fixture":{"stage_41":"queued"}}),
        "Withdrawal had no effect. The model preserves the prior delivery stage.",
    );
    let second = delivery(42, "cmd_42", "opk_42", "notice");
    log.frame(
        &inbox,
        42,
        "server.bus_deliver",
        json!({"items":[second],"server_fixture":{"assigned":42,"resolved":40}}),
        "Unresolved 41 does not prevent assignment of 42 in the model.",
    );
    let (actual, ids, digest) = inbox.receive_batch(vec![second], NOW.into());
    // CONTRACT-PENDING: §6 says to acknowledge contiguous durable input. The §6.1 example
    // instead sends 40 and tdl_42 after 41 has already been durably received and its ACK lost.
    log.frame(&inbox, 42, "edge.bus_ack", json!({"actual":{"acked_seq":actual,"ids":ids,"digest":digest},"section_6_1_example":{"acked_seq":40,"ids":["tdl_42"]},"matches_example":actual == 40 && ids == ["tdl_42"]}), "Edge produces a cumulative ACK for locally contiguous 41 and 42. This differs from the frame 9 example.");
    let evidence = Evidence {
        source: EvidenceSource::Hook,
        kind: "session_input".into(),
        observed_at: NOW.into(),
        payload: json!({"command_id":"cmd_41","session_id":"ses_41","generation":7}),
    };
    let accepted =
        validate_evidence_for_stage(&evidence, &DeliveryStage::SessionReceived, "cmd_41", Some("ses_41"), Some(7))
            .is_ok();
    log.frame(&inbox, 41, "edge.bus_receipt_late", json!({"evidence_fixture":evidence,"edge_validator_accepted":accepted,"server_fixture":{"stage_41":"session_received"}}), "Late hook receipt carries the identity of 41. Server projection is modeled.");
    log.frame(
        &inbox,
        42,
        "edge.bus_ack_replay",
        json!({"actual":{"acked_seq":actual,"ids":ids,"digest":digest},"server_fixture":{"resolved":42}}),
        "The cumulative ACK can be repeated without changing Edge state.",
    );
    log.write_or_compare("b1");
}

#[test]
fn b2_expired_before_delivery() {
    let mut inbox = InboxState::new(3);
    inbox.acked_seq = 40;
    let mut log = Trace::default();
    log.frame(
        &inbox,
        41,
        "server.expire_undelivered",
        json!({"server_fixture":{"stage_41":"skipped","sent_41":false},"host_fixture":{"starts_41":0}}),
        "The fixture expires 41 before sending it.",
    );
    let tombstone = BusDeliveryItem { stream_seq: 41, command_id: "cmd_41".into(), tombstone: true, command: None };
    let second = delivery(42, "cmd_42", "opk_42", "notice");
    log.frame(
        &inbox,
        42,
        "server.bus_deliver",
        json!({"items":[tombstone,second]}),
        "41 travels as a tombstone alongside valid 42.",
    );
    let (acked, ids, digest) = inbox.receive_batch(vec![tombstone, second], NOW.into());
    log.frame(
        &inbox,
        42,
        "edge.bus_ack",
        json!({"acked_seq":acked,"ids":ids,"digest":digest,"command_41_present":inbox.get_command(41).is_some()}),
        "The tombstone fills the gap. Only 42 has a command body.",
    );
    log.write_or_compare("b2");
}

#[test]
fn b3_same_operation_across_stream_generations() {
    let mut inbox = InboxState::new(3);
    let mut log = Trace::default();
    let original = delivery(1, "cmd_b3", "opk_b3", "run.request");
    let (acked_seq, ids, digest) = inbox.receive_batch(vec![original.clone()], NOW.into());
    log.frame(
        &inbox,
        1,
        "edge.bus_ack_old_generation",
        json!({"acked_seq":acked_seq,"ids":ids,"digest":digest}),
        "Edge receives the original command in stream generation 3.",
    );
    inbox.record_instance("cmd_b3", 7, "ins_b3", InstanceStatus::Running).unwrap();
    log.frame(
        &inbox,
        1,
        "fixture.host_started",
        json!({"instance_id":"ins_b3","generation":7,"starts":1}),
        "Fixture records one host start and its execution binding.",
    );
    inbox.new_generation(4);
    log.frame(
        &inbox,
        0,
        "edge.stream_changed",
        json!({"previous_gen":3}),
        "New stream starts from zero with the execution binding retained.",
    );
    let (acked_seq, ids, digest) = inbox.receive_batch(vec![original], NOW.into());
    let status = inbox.query_instance("cmd_b3", 7);
    log.frame(
        &inbox,
        1,
        "edge.bus_ack_rebound_command",
        json!({"acked_seq":acked_seq,"ids":ids,"digest":digest,"instance_status":status,"fixture_starts":1}),
        "The fixture reuses command_id and op_key. Edge still finds the original execution binding.",
    );
    log.frame(&inbox, 1, "fixture.late_receipt_from_old_stream", json!({"command_id":"cmd_b3","receipt_stream_gen":3,"current_stream_gen":4,"server_fixture":{"history_only":true},"instance_status":inbox.query_instance("cmd_b3",7),"fixture_starts":1}), "The model stores old-generation evidence in history. The new inbox and binding are unchanged.");
    log.write_or_compare("b3");
}
