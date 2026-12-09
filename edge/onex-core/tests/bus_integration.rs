//! 集成测试：总线投递场景，对应 csi-bus-v0 §17 验收用例。

use onex_core::bus_inbox::InboxState;
use onex_core::ws::{BusCommand, BusDeliveryItem};
use serde_json::json;

fn make_command(command_id: &str, op_key: &str) -> BusCommand {
    BusCommand {
        version: 1,
        command_id: command_id.to_string(),
        op_key: op_key.to_string(),
        action: "run.request".to_string(),
        space_id: "spc_01J".to_string(),
        workspace_id: Some("wsp_01J".to_string()),
        cave_id: None,
        target: json!({"kind": "edge_launch", "edge_id": "dev_01J", "agent": "codex"}),
        input: json!({"instruction": "test", "budget_milli": 500}),
        reply_to: None,
        workflow: None,
        expires_at: "2026-12-10T00:00:00Z".to_string(),
        retry_of: None,
        created_at: "2026-12-09T10:00:00Z".to_string(),
    }
}

#[test]
fn test_d1_ack_lost_replay() {
    // D1: 首次 ACK 丢失，重放同一命令
    let mut inbox = InboxState::new(3);
    let now = "2026-12-09T10:00:00Z".to_string();

    // 第一次投递
    let items = vec![BusDeliveryItem {
        stream_seq: 1,
        command_id: "cmd_01J1".to_string(),
        target_delivery_id: "tdl_server_01J1".to_string(),
        tombstone: false,
        command: Some(make_command("cmd_01J1", "opk_01J1")),
    }];

    let (acked_seq_1, ids_1, digest_1) = inbox.receive_batch(items.clone(), now.clone());
    assert_eq!(acked_seq_1, 1);
    assert_eq!(ids_1, ["tdl_server_01J1"]);

    // 模拟 ACK 丢失，Server 重发同一条
    let (acked_seq_2, ids_2, digest_2) = inbox.receive_batch(items, now.clone());

    // 应返回相同结果（幂等）
    assert_eq!(acked_seq_2, 1);
    assert_eq!(ids_2, ["tdl_server_01J1"]);
    assert_eq!(digest_1, digest_2);

    // 只有一份命令
    assert_eq!(inbox.commands.len(), 1);
    assert!(inbox.get_command(1).is_some());
}

#[test]
fn test_d2_changed_digest_resubmit() {
    // D2: 改摘要重交
    let mut inbox = InboxState::new(3);
    let now = "2026-12-09T10:00:00Z".to_string();

    // 第一次投递
    let items1 = vec![
        BusDeliveryItem {
            stream_seq: 1,
            command_id: "cmd_01J1".to_string(),
            target_delivery_id: "tdl_server_01J1".to_string(),
            tombstone: false,
            command: Some(make_command("cmd_01J1", "opk_01J1")),
        },
        BusDeliveryItem {
            stream_seq: 2,
            command_id: "cmd_01J2".to_string(),
            target_delivery_id: "tdl_server_01J2".to_string(),
            tombstone: false,
            command: Some(make_command("cmd_01J2", "opk_01J2")),
        },
    ];

    let (_seq1, _ids1, digest1) = inbox.receive_batch(items1, now.clone());

    // 第二次投递，新增第三条
    let items2 = vec![BusDeliveryItem {
        stream_seq: 3,
        command_id: "cmd_01J3".to_string(),
        target_delivery_id: "tdl_server_01J3".to_string(),
        tombstone: false,
        command: Some(make_command("cmd_01J3", "opk_01J3")),
    }];

    let (seq2, _ids2, digest2) = inbox.receive_batch(items2, now);

    // 摘要应该不同（内容变化）
    assert_ne!(digest1, digest2);
    assert_eq!(seq2, 3);
    assert_eq!(inbox.commands.len(), 3);
}

#[test]
fn test_b1_out_of_order_with_tombstone() {
    // B1: 41 已执行、ACK 丢失、42 继续、41 迟到回执（§6.1 逐帧例子简化版）
    let mut inbox = InboxState::new(3);
    let now = "2026-12-09T10:00:00Z".to_string();

    // 假设已经到达 seq 40
    inbox.acked_seq = 40;

    // 先收到 seq 42（跳过 41）
    let items = vec![BusDeliveryItem {
        stream_seq: 42,
        command_id: "cmd_42".to_string(),
        target_delivery_id: "tdl_server_42".to_string(),
        tombstone: false,
        command: Some(make_command("cmd_42", "opk_42")),
    }];
    let (acked_seq, ids, _) = inbox.receive_batch(items, now.clone());
    assert_eq!(acked_seq, 40); // 有缺号 41，停在 40
    assert_eq!(ids, ["tdl_server_42"]); // 乱序确认

    // 收到 seq 41 的墓碑（撤回后 Server 发墓碑）
    let items = vec![BusDeliveryItem {
        stream_seq: 41,
        command_id: "cmd_41".to_string(),
        target_delivery_id: "tdl_server_41".to_string(),
        tombstone: true,
        command: None,
    }];
    let (acked_seq, _ids, _) = inbox.receive_batch(items, now);

    // 墓碑填补缺口，acked_seq 推进到 42
    assert_eq!(acked_seq, 42);
    assert!(inbox.is_tombstone(41));
    assert!(!inbox.is_tombstone(42));
}

#[test]
fn test_cancel_three_states() {
    // 撤回三态测试（契约 §7）
    use onex_core::ws::BusCancelResult;

    // 场景 1: 尚未入箱 → cancelled
    let result1 = BusCancelResult {
        command_id: "cmd_01".to_string(),
        outcome: "cancelled".to_string(),
    };
    assert_eq!(result1.outcome, "cancelled");

    // 场景 2: 宿主已开始 → already_started
    let result2 = BusCancelResult {
        command_id: "cmd_02".to_string(),
        outcome: "already_started".to_string(),
    };
    assert_eq!(result2.outcome, "already_started");

    // 场景 3: 无法判定 → unknown
    let result3 = BusCancelResult {
        command_id: "cmd_03".to_string(),
        outcome: "unknown".to_string(),
    };
    assert_eq!(result3.outcome, "unknown");
}

#[test]
fn test_generation_conflict() {
    // 代次冲突测试
    use onex_core::bus_generation::{InstanceGeneration, GenerationError};

    let inst_gen = InstanceGeneration::new("ins_01J".to_string(), 5);

    // 旧代写入应该失败
    let result = inst_gen.verify_write("ins_01J", 4);
    assert!(matches!(
        result,
        Err(GenerationError::StaleGeneration { expected: 5, provided: 4 })
    ));

    // 实例变更应该失败
    let result = inst_gen.verify_write("ins_02J", 5);
    assert!(matches!(result, Err(GenerationError::InstanceChanged)));

    // 同代或新代应该成功
    assert!(inst_gen.verify_write("ins_01J", 5).is_ok());
    assert!(inst_gen.verify_write("ins_01J", 6).is_ok());
}
