//! 总线命令收件箱，对应 csi-bus-v0 §6 投递与 ACK。

use std::collections::{BTreeMap, BTreeSet};
use serde::{Deserialize, Serialize};
use sha2::{Sha256, Digest};

use crate::ws::{BusCommand, BusDeliveryItem};

/// 收件箱状态，持久化到本地
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboxState {
    /// 当前流代次
    pub stream_gen: u64,
    /// 已连续确认的最高序号
    pub acked_seq: u64,
    /// 已持久化的命令，按 stream_seq 索引
    pub commands: BTreeMap<u64, InboxEntry>,
    /// 墓碑序号集合（已终结但无命令体）
    pub tombstones: BTreeSet<u64>,
    /// Execution records survive stream generation changes.
    #[serde(default)]
    instances: BTreeMap<String, InstanceRecord>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstanceStatus {
    Starting,
    Running,
    NotFound,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct InstanceRecord {
    instance_id: String,
    generation: u64,
    status: InstanceStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboxEntry {
    pub command_id: String,
    pub target_delivery_id: String,
    pub command: BusCommand,
    pub received_at: String,
}

impl InboxState {
    pub fn new(stream_gen: u64) -> Self {
        Self {
            stream_gen,
            acked_seq: 0,
            commands: BTreeMap::new(),
            tombstones: BTreeSet::new(),
            instances: BTreeMap::new(),
        }
    }

    pub fn query_instance(&self, command_id: &str, generation: u64) -> InstanceStatus {
        self.instances.get(command_id)
            .filter(|record| record.generation == generation)
            .map_or(InstanceStatus::NotFound, |record| record.status)
    }

    /// Called by the managed launch lifecycle, not by delivery or query handlers.
    pub fn record_instance(
        &mut self, command_id: &str, generation: u64, instance_id: &str, status: InstanceStatus,
    ) -> Result<(), &'static str> {
        if command_id.is_empty() || generation == 0 || instance_id.is_empty() || status == InstanceStatus::NotFound {
            return Err("invalid instance binding");
        }
        if let Some(record) = self.instances.get(command_id) {
            if record.generation != generation || record.instance_id != instance_id {
                return Err("command already bound to another instance or generation");
            }
            if record.status == InstanceStatus::Running && status == InstanceStatus::Starting {
                return Err("instance already running");
            }
        }
        self.instances.insert(command_id.into(), InstanceRecord { instance_id: instance_id.into(), generation, status });
        Ok(())
    }

    /// 处理一批投递，返回需要回 ACK 的 (acked_seq, ids, digest)
    pub fn receive_batch(&mut self, items: Vec<BusDeliveryItem>, now: String) -> (u64, Vec<String>, String) {
        let mut ooo_ids = Vec::new();

        for item in items {
            if item.tombstone {
                // 墓碑：记录序号已终结，不执行
                self.tombstones.insert(item.stream_seq);
                self.commands.remove(&item.stream_seq);
            } else if let Some(command) = item.command {
                let entry = InboxEntry {
                    command_id: item.command_id.clone(),
                    target_delivery_id: format!("tdl_{}", &item.command_id[4..]), // cmd_ → tdl_
                    command,
                    received_at: now.clone(),
                };
                self.commands.insert(item.stream_seq, entry);
            }

            // 检查是否可以推进 acked_seq
            if item.stream_seq == self.acked_seq + 1 {
                self.acked_seq = item.stream_seq;
                // 继续推进连续段
                while self.acked_seq < u64::MAX
                    && (self.commands.contains_key(&(self.acked_seq + 1))
                        || self.tombstones.contains(&(self.acked_seq + 1)))
                {
                    self.acked_seq += 1;
                }
            } else if item.stream_seq > self.acked_seq + 1 {
                // 乱序，记入 ids
                ooo_ids.push(item.command_id);
            }
        }

        let digest = self.calculate_digest();
        (self.acked_seq, ooo_ids, digest)
    }

    /// 计算摘要：SHA-256(gen + "\n" + 排序后的 id，换行分隔)
    fn calculate_digest(&self) -> String {
        let mut all_ids: Vec<String> = self.commands.values().map(|e| e.target_delivery_id.clone()).collect();
        all_ids.sort();

        let mut hasher = Sha256::new();
        hasher.update(format!("{}\n", self.stream_gen));
        for id in all_ids {
            hasher.update(id.as_bytes());
            hasher.update(b"\n");
        }
        format!("{:x}", hasher.finalize())
    }

    /// 获取指定序号的命令
    pub fn get_command(&self, stream_seq: u64) -> Option<&InboxEntry> {
        self.commands.get(&stream_seq)
    }

    /// 检查某序号是否是墓碑
    pub fn is_tombstone(&self, stream_seq: u64) -> bool {
        self.tombstones.contains(&stream_seq)
    }

    /// 换代：清空旧命令，重置序号
    pub fn new_generation(&mut self, new_gen: u64) {
        self.stream_gen = new_gen;
        self.acked_seq = 0;
        self.commands.clear();
        self.tombstones.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ws::BusCommand;
    use serde_json::json;

    fn make_command(command_id: &str) -> BusCommand {
        BusCommand {
            version: 1,
            command_id: command_id.to_string(),
            op_key: format!("opk_{}", &command_id[4..]),
            action: "run.request".to_string(),
            space_id: "spc_01".to_string(),
            workspace_id: Some("wsp_01".to_string()),
            cave_id: None,
            target: json!({"kind": "edge_launch", "edge_id": "dev_01", "agent": "codex"}),
            input: json!({"instruction": "test"}),
            reply_to: None,
            workflow: None,
            expires_at: "2026-12-10T00:00:00Z".to_string(),
            retry_of: None,
            created_at: "2026-12-09T10:00:00Z".to_string(),
        }
    }

    #[test]
    fn instance_query_survives_serialization_and_stream_change() {
        let mut inbox: InboxState = serde_json::from_value(serde_json::json!({
            "stream_gen":3,"acked_seq":0,"commands":{},"tombstones":[]
        })).unwrap();
        assert_eq!(inbox.query_instance("cmd_c3", 7), InstanceStatus::NotFound);
        inbox.record_instance("cmd_c3", 7, "ins_c3", InstanceStatus::Starting).unwrap();
        inbox.new_generation(4);
        let saved = serde_json::to_vec(&inbox).unwrap();
        let mut recovered: InboxState = serde_json::from_slice(&saved).unwrap();
        assert_eq!(recovered.query_instance("cmd_c3", 7), InstanceStatus::Starting);
        assert_eq!(recovered.query_instance("cmd_c3", 8), InstanceStatus::NotFound);
        recovered.record_instance("cmd_c3", 7, "ins_c3", InstanceStatus::Running).unwrap();
        assert_eq!(recovered.query_instance("cmd_c3", 7), InstanceStatus::Running);
    }

    #[test]
    fn test_sequential_delivery() {
        let mut inbox = InboxState::new(3);
        let items = vec![
            BusDeliveryItem {
                stream_seq: 1,
                command_id: "cmd_01".to_string(),
                tombstone: false,
                command: Some(make_command("cmd_01")),
            },
            BusDeliveryItem {
                stream_seq: 2,
                command_id: "cmd_02".to_string(),
                tombstone: false,
                command: Some(make_command("cmd_02")),
            },
        ];

        let (acked_seq, ids, _digest) = inbox.receive_batch(items, "2026-12-09T10:00:00Z".to_string());
        assert_eq!(acked_seq, 2);
        assert!(ids.is_empty());
        assert_eq!(inbox.commands.len(), 2);
    }

    #[test]
    fn test_out_of_order_delivery() {
        let mut inbox = InboxState::new(3);

        // 先收到 seq 2，乱序
        let items = vec![BusDeliveryItem {
            stream_seq: 2,
            command_id: "cmd_02".to_string(),
            tombstone: false,
            command: Some(make_command("cmd_02")),
        }];
        let (acked_seq, ids, _) = inbox.receive_batch(items, "2026-12-09T10:00:00Z".to_string());
        assert_eq!(acked_seq, 0); // 有缺号，停在 0
        assert_eq!(ids, vec!["cmd_02"]);

        // 再收到 seq 1，填补缺口
        let items = vec![BusDeliveryItem {
            stream_seq: 1,
            command_id: "cmd_01".to_string(),
            tombstone: false,
            command: Some(make_command("cmd_01")),
        }];
        let (acked_seq, ids, _) = inbox.receive_batch(items, "2026-12-09T10:00:01Z".to_string());
        assert_eq!(acked_seq, 2); // 推进到 2
        assert!(ids.is_empty());
    }

    #[test]
    fn test_tombstone() {
        let mut inbox = InboxState::new(3);

        let items = vec![
            BusDeliveryItem {
                stream_seq: 1,
                command_id: "cmd_01".to_string(),
                tombstone: false,
                command: Some(make_command("cmd_01")),
            },
            BusDeliveryItem {
                stream_seq: 2,
                command_id: "cmd_02".to_string(),
                tombstone: true, // 墓碑
                command: None,
            },
        ];

        let (acked_seq, _, _) = inbox.receive_batch(items, "2026-12-09T10:00:00Z".to_string());
        assert_eq!(acked_seq, 2);
        assert!(inbox.is_tombstone(2));
        assert_eq!(inbox.commands.len(), 1); // 只有 cmd_01
    }

    #[test]
    fn test_digest_calculation() {
        let mut inbox = InboxState::new(3);

        let items = vec![
            BusDeliveryItem {
                stream_seq: 1,
                command_id: "cmd_01J1".to_string(),
                tombstone: false,
                command: Some(make_command("cmd_01J1")),
            },
            BusDeliveryItem {
                stream_seq: 2,
                command_id: "cmd_01J2".to_string(),
                tombstone: false,
                command: Some(make_command("cmd_01J2")),
            },
        ];

        let (_, _, digest1) = inbox.receive_batch(items, "2026-12-09T10:00:00Z".to_string());

        // 摘要应该是确定的
        let (_, _, digest2) = inbox.receive_batch(vec![], "2026-12-09T10:00:01Z".to_string());
        assert_eq!(digest1, digest2);

        // 添加新命令应该改变摘要
        let items = vec![BusDeliveryItem {
            stream_seq: 3,
            command_id: "cmd_01J3".to_string(),
            tombstone: false,
            command: Some(make_command("cmd_01J3")),
        }];
        let (_, _, digest3) = inbox.receive_batch(items, "2026-12-09T10:00:02Z".to_string());
        assert_ne!(digest1, digest3);
    }
}
