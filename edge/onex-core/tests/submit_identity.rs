use onex_core::submit_identity::{SubmitDeduplicator, SubmitIdentity, SubmitResult};

fn submit(ledger: &mut SubmitDeduplicator, key: &str, revision: u64, hash: &str) -> SubmitResult {
    ledger.judge("cmd_d", "ses_d", &SubmitIdentity::new(key.into(), revision, hash.into()))
}

#[test]
fn submit_identity_d1_response_lost_replays_one_delivery() {
    let mut ledger = SubmitDeduplicator::new();
    let mut calls = ["sbk_d1", "sbk_d1"].map(|key| submit(&mut ledger, key, 1, "hash_v1"));
    let [SubmitResult::NewVersion { receipt_id: original }, SubmitResult::Replay { receipt_id: retry }] =
        &mut calls
    else {
        panic!("expected one new delivery and one replay, got {calls:?}");
    };
    assert_eq!(original, retry);
}

#[test]
fn submit_identity_d2_conflicts_preserve_first_version() {
    let mut ledger = SubmitDeduplicator::new();
    let SubmitResult::NewVersion { receipt_id: original } = submit(&mut ledger, "sbk_d2", 1, "hash_v1") else {
        panic!("first submission did not create a delivery");
    };
    let duplicate = submit(&mut ledger, "sbk_d2", 1, "changed");
    assert_eq!(duplicate.conflict_reason(), Some("duplicate_content"));
    assert_eq!(submit(&mut ledger, "sbk_d2", 2, "hash_v1"), SubmitResult::DuplicateContent);
    let occupied = submit(&mut ledger, "sbk_d2_new", 1, "changed");
    assert_eq!(occupied.conflict_reason(), Some("already_submitted"));
    let SubmitResult::NewVersion { receipt_id: second } = submit(&mut ledger, "sbk_d2_new", 2, "changed") else {
        panic!("second revision did not create a delivery");
    };
    assert_ne!(original, second);
    assert_eq!(submit(&mut ledger, "sbk_d2", 1, "hash_v1"), SubmitResult::Replay { receipt_id: original });
}

#[test]
fn submit_identity_fresh_key_replays_an_older_matching_version() {
    let mut ledger = SubmitDeduplicator::new();
    let SubmitResult::NewVersion { receipt_id } = submit(&mut ledger, "sbk_first", 1, "hash_v1") else {
        panic!("first version did not create a delivery");
    };
    assert!(matches!(submit(&mut ledger, "sbk_second", 2, "hash_v2"), SubmitResult::NewVersion { .. }));
    let replay = SubmitResult::Replay { receipt_id };
    assert_eq!(submit(&mut ledger, "sbk_alias", 1, "hash_v1"), replay);
    assert_eq!(submit(&mut ledger, "sbk_alias", 1, "hash_v1"), replay);
    assert_eq!(submit(&mut ledger, "sbk_alias", 2, "hash_v2"), SubmitResult::DuplicateContent);
}
