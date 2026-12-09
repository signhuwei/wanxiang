//! 代次管理与运行报告，对应 csi-bus-v0 和 onexd-api v0.1。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// 代次冲突错误
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GenerationError {
    /// 旧代写入，返回 conflict + stale_generation
    StaleGeneration { expected: u64, provided: u64 },
    /// 实例已变更
    InstanceChanged,
}

/// 运行状态
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    Queued,
    Starting,
    Running,
    WaitingInput,
    WaitingApproval,
    Completed,
    Failed,
    Cancelled,
}

/// 运行报告条目
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunReportEntry {
    pub run_id: String,
    pub event_id: String,
    pub revision: u64,
    pub state: RunState,
    pub cancel_requested: bool,
    pub instance_id: Option<String>,
    pub session_id: Option<String>,
    pub generation: Option<u64>,
    pub evidence: serde_json::Value,
    pub at: String,
}

/// 运行报告去重器：按 revision 取最大，event_id 去重
#[derive(Debug, Clone)]
pub struct RunReportDeduplicator {
    /// run_id -> (highest_revision, seen_event_ids)
    runs: HashMap<String, (u64, std::collections::HashSet<String>)>,
}

impl RunReportDeduplicator {
    pub fn new() -> Self {
        Self {
            runs: HashMap::new(),
        }
    }

    /// 检查是否应接受此报告
    /// 返回 Ok(true) 表示应接受，Ok(false) 表示已见过，Err 表示 revision 更旧
    pub fn should_accept(&mut self, report: &RunReportEntry) -> Result<bool, String> {
        let entry = self.runs.entry(report.run_id.clone()).or_insert((0, std::collections::HashSet::new()));

        // 检查 revision
        if report.revision < entry.0 {
            return Err(format!(
                "Stale revision: current {}, provided {}",
                entry.0, report.revision
            ));
        }

        // revision 更高，接受并更新
        if report.revision > entry.0 {
            entry.0 = report.revision;
            entry.1.clear(); // 清空旧 revision 的 event_ids
            entry.1.insert(report.event_id.clone());
            return Ok(true);
        }

        // revision 相同，检查 event_id 去重
        if entry.1.contains(&report.event_id) {
            return Ok(false); // 已见过
        }

        entry.1.insert(report.event_id.clone());
        Ok(true)
    }
}

/// 实例代次状态
#[derive(Debug, Clone)]
pub struct InstanceGeneration {
    pub instance_id: String,
    pub generation: u64,
}

impl InstanceGeneration {
    pub fn new(instance_id: String, generation: u64) -> Self {
        Self { instance_id, generation }
    }

    /// 验证写入操作的代次
    pub fn verify_write(&self, instance_id: &str, generation: u64) -> Result<(), GenerationError> {
        if instance_id != self.instance_id {
            return Err(GenerationError::InstanceChanged);
        }

        if generation < self.generation {
            return Err(GenerationError::StaleGeneration {
                expected: self.generation,
                provided: generation,
            });
        }

        Ok(())
    }

    /// 推进代次
    pub fn advance(&mut self, new_generation: u64) {
        if new_generation > self.generation {
            self.generation = new_generation;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_report(run_id: &str, event_id: &str, revision: u64, state: RunState) -> RunReportEntry {
        RunReportEntry {
            run_id: run_id.to_string(),
            event_id: event_id.to_string(),
            revision,
            state,
            cancel_requested: false,
            instance_id: Some("ins_01".to_string()),
            session_id: Some("ses_01".to_string()),
            generation: Some(1),
            evidence: json!({}),
            at: "2026-12-09T10:00:00Z".to_string(),
        }
    }

    #[test]
    fn test_deduplicator_accepts_first_report() {
        let mut dedup = RunReportDeduplicator::new();
        let report = make_report("run_01", "evt_01", 1, RunState::Starting);

        assert!(dedup.should_accept(&report).unwrap());
    }

    #[test]
    fn test_deduplicator_rejects_duplicate_event_id() {
        let mut dedup = RunReportDeduplicator::new();
        let report = make_report("run_01", "evt_01", 1, RunState::Starting);

        assert!(dedup.should_accept(&report).unwrap());
        assert!(!dedup.should_accept(&report).unwrap()); // 重复
    }

    #[test]
    fn test_deduplicator_accepts_different_event_id_same_revision() {
        let mut dedup = RunReportDeduplicator::new();
        let report1 = make_report("run_01", "evt_01", 1, RunState::Starting);
        let report2 = make_report("run_01", "evt_02", 1, RunState::Running);

        assert!(dedup.should_accept(&report1).unwrap());
        assert!(dedup.should_accept(&report2).unwrap());
    }

    #[test]
    fn test_deduplicator_accepts_higher_revision() {
        let mut dedup = RunReportDeduplicator::new();
        let report1 = make_report("run_01", "evt_01", 1, RunState::Starting);
        let report2 = make_report("run_01", "evt_02", 2, RunState::Running);

        assert!(dedup.should_accept(&report1).unwrap());
        assert!(dedup.should_accept(&report2).unwrap());
    }

    #[test]
    fn test_deduplicator_rejects_lower_revision() {
        let mut dedup = RunReportDeduplicator::new();
        let report1 = make_report("run_01", "evt_01", 2, RunState::Running);
        let report2 = make_report("run_01", "evt_02", 1, RunState::Starting);

        assert!(dedup.should_accept(&report1).unwrap());
        assert!(dedup.should_accept(&report2).is_err());
    }

    #[test]
    fn test_deduplicator_clears_old_event_ids_on_revision_bump() {
        let mut dedup = RunReportDeduplicator::new();
        let report1 = make_report("run_01", "evt_01", 1, RunState::Starting);
        let report2 = make_report("run_01", "evt_01", 2, RunState::Running); // 同 event_id，新 revision

        assert!(dedup.should_accept(&report1).unwrap());
        assert!(dedup.should_accept(&report2).unwrap()); // 应接受，因为 revision 更高
    }

    #[test]
    fn test_generation_verify_write_success() {
        let inst_gen = InstanceGeneration::new("ins_01".to_string(), 5);
        assert!(inst_gen.verify_write("ins_01", 5).is_ok());
        assert!(inst_gen.verify_write("ins_01", 6).is_ok());
    }

    #[test]
    fn test_generation_verify_write_stale() {
        let inst_gen = InstanceGeneration::new("ins_01".to_string(), 5);
        let result = inst_gen.verify_write("ins_01", 4);

        assert!(matches!(result, Err(GenerationError::StaleGeneration { expected: 5, provided: 4 })));
    }

    #[test]
    fn test_generation_verify_write_instance_changed() {
        let inst_gen = InstanceGeneration::new("ins_01".to_string(), 5);
        let result = inst_gen.verify_write("ins_02", 5);

        assert!(matches!(result, Err(GenerationError::InstanceChanged)));
    }

    #[test]
    fn test_generation_advance() {
        let mut inst_gen = InstanceGeneration::new("ins_01".to_string(), 5);
        inst_gen.advance(7);
        assert_eq!(inst_gen.generation, 7);

        // 不倒退
        inst_gen.advance(6);
        assert_eq!(inst_gen.generation, 7);
    }
}
