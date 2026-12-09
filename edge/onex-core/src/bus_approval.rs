//! 批准句柄与提交身份，对应 onexd-api v0.1 §3.5 和 §3.3。

use serde::{Deserialize, Serialize};

/// 批准句柄绑定（apr_ 前缀）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovalHandle {
    pub approval_id: String,
    pub install_id: String,
    pub instance_id: String,
    pub native_request_id: String,
    pub run_id: String,
    pub generation: u64,
    pub request_revision: u64,
    pub created_at: String,
}

impl ApprovalHandle {
    /// 验证批准是否仍然有效
    pub fn is_valid_for(
        &self,
        current_instance_id: &str,
        current_generation: u64,
    ) -> Result<(), ApprovalError> {
        if self.instance_id != current_instance_id {
            return Err(ApprovalError::InstanceChanged);
        }

        if self.generation != current_generation {
            return Err(ApprovalError::StaleGeneration {
                expected: current_generation,
                provided: self.generation,
            });
        }

        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApprovalError {
    InstanceChanged,
    StaleGeneration { expected: u64, provided: u64 },
    AlreadyDecided { existing_decision: String },
}

/// 批准决定记录
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovalDecision {
    pub approval_id: String,
    pub decision: String, // "allow_once" | "deny"
    pub recorded_at: String,
    pub effective: bool, // 宿主是否已采用
}

/// 实例影响预览（instance.impact 返回）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstanceImpact {
    pub instance_id: String,
    pub generation: u64,
    pub impact_revision: u64,
    pub affected_sessions: Vec<String>,
    pub affected_runs: Vec<String>,
    pub in_flight: Vec<String>,
}

impl InstanceImpact {
    /// 验证 impact_revision 是否匹配
    pub fn verify_revision(&self, provided_revision: u64) -> Result<(), ImpactError> {
        if self.impact_revision != provided_revision {
            return Err(ImpactError::StaleImpact {
                expected: self.impact_revision,
                provided: provided_revision,
            });
        }
        Ok(())
    }

    /// 计算影响修订号（基于受影响对象的哈希）
    pub fn calculate_revision(sessions: &[String], runs: &[String], in_flight: &[String]) -> u64 {
        use std::collections::hash_map::DefaultHasher;
        use std::hash::{Hash, Hasher};

        let mut hasher = DefaultHasher::new();
        for s in sessions {
            s.hash(&mut hasher);
        }
        for r in runs {
            r.hash(&mut hasher);
        }
        for i in in_flight {
            i.hash(&mut hasher);
        }
        hasher.finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImpactError {
    StaleImpact { expected: u64, provided: u64 },
}

/// 提交身份（三个独立字段）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitIdentity {
    /// 重试身份：网络重试用同一个
    pub submit_key: String,
    /// 版本：改内容必须加一
    pub deliverable_revision: u64,
    /// 内容一致性：同版本同哈希才是重放
    pub content_hash: String,
}

impl SubmitIdentity {
    pub fn new(submit_key: String, deliverable_revision: u64, content_hash: String) -> Self {
        Self {
            submit_key,
            deliverable_revision,
            content_hash,
        }
    }
}

/// 提交判定结果
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubmitResult {
    /// 重放：同 submit_key、同载荷，返回原回执
    Replay { receipt_id: String },
    /// 冲突：同 submit_key、异载荷
    DuplicateContent,
    /// 冲突：新 submit_key、同 deliverable_revision、异 content_hash
    AlreadySubmitted,
    /// 新版本：生成新的 del_
    NewVersion { receipt_id: String },
}

/// 提交去重器
#[derive(Debug, Clone)]
pub struct SubmitDeduplicator {
    /// (command_id, session_id) -> Vec<(submit_key, revision, hash, receipt_id)>
    submissions: std::collections::HashMap<(String, String), Vec<SubmissionRecord>>,
}

#[derive(Debug, Clone)]
struct SubmissionRecord {
    submit_key: String,
    deliverable_revision: u64,
    content_hash: String,
    receipt_id: String,
}

impl SubmitDeduplicator {
    pub fn new() -> Self {
        Self {
            submissions: std::collections::HashMap::new(),
        }
    }

    /// 判定提交应该如何处理
    pub fn judge(
        &mut self,
        command_id: &str,
        session_id: &str,
        identity: &SubmitIdentity,
    ) -> SubmitResult {
        let key = (command_id.to_string(), session_id.to_string());
        let records = self.submissions.entry(key).or_insert_with(Vec::new);

        // 检查是否已有相同 submit_key 的记录
        if let Some(existing) = records.iter().find(|r| r.submit_key == identity.submit_key) {
            if existing.content_hash == identity.content_hash {
                // 同 submit_key、同载荷 → 重放
                return SubmitResult::Replay {
                    receipt_id: existing.receipt_id.clone(),
                };
            } else {
                // 同 submit_key、异载荷 → duplicate_content
                return SubmitResult::DuplicateContent;
            }
        }

        // 新 submit_key，检查版本冲突
        if let Some(existing) = records
            .iter()
            .find(|r| r.deliverable_revision == identity.deliverable_revision)
        {
            if existing.content_hash != identity.content_hash {
                // 同版本、异哈希 → already_submitted
                return SubmitResult::AlreadySubmitted;
            }
        }

        // 新版本，生成新的 receipt_id
        let receipt_id = format!("rct_{}", uuid_tail(&identity.submit_key));
        records.push(SubmissionRecord {
            submit_key: identity.submit_key.clone(),
            deliverable_revision: identity.deliverable_revision,
            content_hash: identity.content_hash.clone(),
            receipt_id: receipt_id.clone(),
        });

        SubmitResult::NewVersion { receipt_id }
    }
}

fn uuid_tail(s: &str) -> &str {
    s.get(4..).unwrap_or(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_approval_handle_validation() {
        let handle = ApprovalHandle {
            approval_id: "apr_01J".to_string(),
            install_id: "ist_01J".to_string(),
            instance_id: "ins_01J".to_string(),
            native_request_id: "req_01".to_string(),
            run_id: "run_01J".to_string(),
            generation: 5,
            request_revision: 1,
            created_at: "2026-12-09T10:00:00Z".to_string(),
        };

        // 同实例同代次 → 有效
        assert!(handle.is_valid_for("ins_01J", 5).is_ok());

        // 实例已变 → 无效
        let result = handle.is_valid_for("ins_02J", 5);
        assert!(matches!(result, Err(ApprovalError::InstanceChanged)));

        // 代次已变 → 无效
        let result = handle.is_valid_for("ins_01J", 6);
        assert!(matches!(
            result,
            Err(ApprovalError::StaleGeneration { expected: 6, provided: 5 })
        ));
    }

    #[test]
    fn test_instance_impact_revision() {
        let sessions = vec!["ses_01".to_string(), "ses_02".to_string()];
        let runs = vec!["run_01".to_string()];
        let in_flight = vec!["req_01".to_string()];

        let revision = InstanceImpact::calculate_revision(&sessions, &runs, &in_flight);

        let impact = InstanceImpact {
            instance_id: "ins_01J".to_string(),
            generation: 5,
            impact_revision: revision,
            affected_sessions: sessions.clone(),
            affected_runs: runs.clone(),
            in_flight: in_flight.clone(),
        };

        // 匹配的 revision
        assert!(impact.verify_revision(revision).is_ok());

        // 不匹配的 revision（会话集合已变）
        let sessions2 = vec!["ses_01".to_string(), "ses_03".to_string()];
        let revision2 = InstanceImpact::calculate_revision(&sessions2, &runs, &in_flight);
        let result = impact.verify_revision(revision2);
        assert!(matches!(result, Err(ImpactError::StaleImpact { .. })));
    }

    #[test]
    fn test_submit_replay() {
        let mut dedup = SubmitDeduplicator::new();
        let identity = SubmitIdentity::new("sbk_01J".to_string(), 1, "hash_abc".to_string());

        // 首次提交
        let result = dedup.judge("cmd_01J", "ses_01J", &identity);
        assert!(matches!(result, SubmitResult::NewVersion { .. }));

        // 重放：同 submit_key、同载荷
        let result = dedup.judge("cmd_01J", "ses_01J", &identity);
        assert!(matches!(result, SubmitResult::Replay { .. }));
    }

    #[test]
    fn test_submit_duplicate_content() {
        let mut dedup = SubmitDeduplicator::new();
        let identity1 = SubmitIdentity::new("sbk_01J".to_string(), 1, "hash_abc".to_string());

        // 首次提交
        dedup.judge("cmd_01J", "ses_01J", &identity1);

        // 同 submit_key、异载荷
        let identity2 = SubmitIdentity::new("sbk_01J".to_string(), 1, "hash_xyz".to_string());
        let result = dedup.judge("cmd_01J", "ses_01J", &identity2);
        assert_eq!(result, SubmitResult::DuplicateContent);
    }

    #[test]
    fn test_submit_already_submitted() {
        let mut dedup = SubmitDeduplicator::new();
        let identity1 = SubmitIdentity::new("sbk_01J".to_string(), 1, "hash_abc".to_string());

        // 首次提交
        dedup.judge("cmd_01J", "ses_01J", &identity1);

        // 新 submit_key、同版本、异哈希
        let identity2 = SubmitIdentity::new("sbk_02J".to_string(), 1, "hash_xyz".to_string());
        let result = dedup.judge("cmd_01J", "ses_01J", &identity2);
        assert_eq!(result, SubmitResult::AlreadySubmitted);
    }

    #[test]
    fn test_submit_new_version() {
        let mut dedup = SubmitDeduplicator::new();
        let identity1 = SubmitIdentity::new("sbk_01J".to_string(), 1, "hash_abc".to_string());

        // 首次提交
        dedup.judge("cmd_01J", "ses_01J", &identity1);

        // 新版本：新 submit_key、新 revision
        let identity2 = SubmitIdentity::new("sbk_02J".to_string(), 2, "hash_xyz".to_string());
        let result = dedup.judge("cmd_01J", "ses_01J", &identity2);
        assert!(matches!(result, SubmitResult::NewVersion { .. }));
    }

    #[test]
    fn test_submit_new_version_requires_new_key() {
        let mut dedup = SubmitDeduplicator::new();
        let identity1 = SubmitIdentity::new("sbk_01J".to_string(), 1, "hash_abc".to_string());

        // 首次提交 v1
        dedup.judge("cmd_01J", "ses_01J", &identity1);

        // 改内容，必须用新 submit_key + 新 revision
        // 如果沿用旧 submit_key，会被判为 duplicate_content
        let identity2_bad = SubmitIdentity::new("sbk_01J".to_string(), 2, "hash_xyz".to_string());
        let result = dedup.judge("cmd_01J", "ses_01J", &identity2_bad);
        assert_eq!(result, SubmitResult::DuplicateContent);
    }
}
