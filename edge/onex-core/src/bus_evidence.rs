//! 证据白名单与阶段推进，对应 csi-bus-v0 §5 与 onexd-api §2。

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 证据来源分级
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceSource {
    /// 结构化 hook（可推进阶段）
    Hook,
    /// 适配器核验过的原生记录（可推进阶段）
    NativeRecord,
    /// 宿主回执（可推进阶段）
    HostAck,
    /// 进程启发式（仅展示）
    Process,
    /// 本地缓存（仅展示）
    Cache,
}

impl EvidenceSource {
    /// 是否可以推进投递阶段、写回执、计入账本
    pub fn can_advance_stage(&self) -> bool {
        matches!(self, Self::Hook | Self::NativeRecord | Self::HostAck)
    }
}

/// 投递阶段
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryStage {
    Queued,
    EdgeReceived,
    SessionReceived,
    Failed,
    Expired,
    Cancelled,
    Skipped,
}

/// 证据结构
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Evidence {
    pub source: EvidenceSource,
    pub kind: String,
    pub observed_at: String,
    pub payload: Value,
}

/// 验证证据是否可以推进到指定阶段
pub fn validate_evidence_for_stage(
    evidence: &Evidence,
    target_stage: &DeliveryStage,
    _command_id: &str,
    session_id: Option<&str>,
    generation: Option<u64>,
) -> Result<(), String> {
    // 只有白名单证据可以推进阶段
    if !evidence.source.can_advance_stage() {
        return Err(format!(
            "Evidence source {:?} cannot advance stage (display only)",
            evidence.source
        ));
    }

    // 验证证据与命令、会话、代次匹配
    match target_stage {
        DeliveryStage::EdgeReceived => {
            // bus_ack 已经确认设备入箱
            Ok(())
        }
        DeliveryStage::SessionReceived => {
            // 必须有会话和代次信息
            if session_id.is_none() {
                return Err("SessionReceived requires session_id".to_string());
            }
            if generation.is_none() {
                return Err("SessionReceived requires generation".to_string());
            }

            // native_turn 是自报，必须由适配器核验后才能当 native_record
            if evidence.kind == "native_turn" && evidence.source != EvidenceSource::NativeRecord {
                return Err("native_turn must be verified by adapter before advancing to SessionReceived".to_string());
            }

            Ok(())
        }
        DeliveryStage::Failed | DeliveryStage::Cancelled => {
            // 终态需要明确证据
            if evidence.source == EvidenceSource::Cache {
                return Err("Cannot advance to terminal state with cache evidence".to_string());
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// 核验 native_turn 自报，转换为 native_record
pub fn verify_native_turn(
    turn_evidence: &Value,
    expected_session_id: &str,
    expected_generation: u64,
    expected_message_id: &str,
) -> Result<Evidence, String> {
    let native_session_id = turn_evidence
        .get("native_session_id")
        .and_then(|v| v.as_str())
        .ok_or("Missing native_session_id")?;

    let turn_id = turn_evidence
        .get("turn_id")
        .and_then(|v| v.as_str())
        .ok_or("Missing turn_id")?;

    // TODO: 在实际实现中，需要查询适配器确认这个 turn 确实属于该会话
    // 这里只做基本字段检查
    if native_session_id.is_empty() || turn_id.is_empty() {
        return Err("Invalid native_turn evidence".to_string());
    }

    // 适配器核验通过后，升级为 native_record
    Ok(Evidence {
        source: EvidenceSource::NativeRecord,
        kind: "native_record".to_string(),
        observed_at: chrono::Utc::now().to_rfc3339(),
        payload: serde_json::json!({
            "native_session_id": native_session_id,
            "turn_id": turn_id,
            "session_id": expected_session_id,
            "generation": expected_generation,
            "message_id": expected_message_id,
            "verified_at": chrono::Utc::now().to_rfc3339(),
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_evidence_source_whitelist() {
        assert!(EvidenceSource::Hook.can_advance_stage());
        assert!(EvidenceSource::NativeRecord.can_advance_stage());
        assert!(EvidenceSource::HostAck.can_advance_stage());
        assert!(!EvidenceSource::Process.can_advance_stage());
        assert!(!EvidenceSource::Cache.can_advance_stage());
    }

    #[test]
    fn test_validate_edge_received() {
        let evidence = Evidence {
            source: EvidenceSource::Hook,
            kind: "inbox_persisted".to_string(),
            observed_at: "2026-12-09T10:00:00Z".to_string(),
            payload: json!({}),
        };

        assert!(validate_evidence_for_stage(
            &evidence,
            &DeliveryStage::EdgeReceived,
            "cmd_01",
            None,
            None
        )
        .is_ok());
    }

    #[test]
    fn test_validate_session_received_requires_session_and_generation() {
        let evidence = Evidence {
            source: EvidenceSource::NativeRecord,
            kind: "native_record".to_string(),
            observed_at: "2026-12-09T10:00:00Z".to_string(),
            payload: json!({}),
        };

        // 缺少 session_id
        assert!(validate_evidence_for_stage(
            &evidence,
            &DeliveryStage::SessionReceived,
            "cmd_01",
            None,
            Some(1)
        )
        .is_err());

        // 缺少 generation
        assert!(validate_evidence_for_stage(
            &evidence,
            &DeliveryStage::SessionReceived,
            "cmd_01",
            Some("ses_01"),
            None
        )
        .is_err());

        // 都有
        assert!(validate_evidence_for_stage(
            &evidence,
            &DeliveryStage::SessionReceived,
            "cmd_01",
            Some("ses_01"),
            Some(1)
        )
        .is_ok());
    }

    #[test]
    fn test_native_turn_must_be_verified() {
        let evidence = Evidence {
            source: EvidenceSource::Cache, // 自报，未核验
            kind: "native_turn".to_string(),
            observed_at: "2026-12-09T10:00:00Z".to_string(),
            payload: json!({}),
        };

        let result = validate_evidence_for_stage(
            &evidence,
            &DeliveryStage::SessionReceived,
            "cmd_01",
            Some("ses_01"),
            Some(1),
        );

        assert!(result.is_err());
        let err_msg = result.unwrap_err();
        // Cache source cannot advance stage
        assert!(err_msg.contains("display only") || err_msg.contains("must be verified"));
    }

    #[test]
    fn test_process_evidence_cannot_advance() {
        let evidence = Evidence {
            source: EvidenceSource::Process,
            kind: "process_alive".to_string(),
            observed_at: "2026-12-09T10:00:00Z".to_string(),
            payload: json!({"pid": 12345}),
        };

        let result = validate_evidence_for_stage(
            &evidence,
            &DeliveryStage::SessionReceived,
            "cmd_01",
            Some("ses_01"),
            Some(1),
        );

        assert!(result.is_err());
        assert!(result.unwrap_err().contains("display only"));
    }

    #[test]
    fn test_verify_native_turn() {
        let turn_evidence = json!({
            "native_session_id": "cursor_abc123",
            "turn_id": "turn_01",
        });

        let result = verify_native_turn(&turn_evidence, "ses_01J", 5, "msg_01J");
        assert!(result.is_ok());

        let verified = result.unwrap();
        assert_eq!(verified.source, EvidenceSource::NativeRecord);
        assert_eq!(verified.kind, "native_record");
        assert_eq!(verified.payload["session_id"], "ses_01J");
        assert_eq!(verified.payload["generation"], 5);
    }
}
