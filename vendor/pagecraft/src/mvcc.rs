use std::collections::BTreeMap;

pub type TxId = u64;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Active,
    Committed,
    Aborted,
}

pub struct Snapshot {
    pub own: TxId,
    pub upper: TxId,
    pub active: Vec<TxId>,
}
pub struct Version {
    pub created_by: TxId,
    pub deleted_by: Option<TxId>,
    pub name: String,
}

pub fn visible(version: &Version, snapshot: &Snapshot, status: &BTreeMap<TxId, Status>) -> bool {
    let committed_before = |tx: TxId| {
        tx < snapshot.upper
            && !snapshot.active.contains(&tx)
            && status.get(&tx) == Some(&Status::Committed)
    };
    let created = version.created_by == snapshot.own || committed_before(version.created_by);
    let deleted = version
        .deleted_by
        .is_some_and(|tx| tx == snapshot.own || committed_before(tx));
    created && !deleted
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn committing_after_snapshot_does_not_rewrite_the_past() {
        let status = BTreeMap::from([
            (1, Status::Committed),
            (2, Status::Committed),
            (3, Status::Active),
        ]);
        let old_snapshot = Snapshot {
            own: 3,
            upper: 4,
            active: vec![2],
        };
        let fresh_snapshot = Snapshot {
            own: 3,
            upper: 4,
            active: vec![],
        };
        let old = Version {
            created_by: 1,
            deleted_by: Some(2),
            name: "Ada".into(),
        };
        let new = Version {
            created_by: 2,
            deleted_by: None,
            name: "Grace".into(),
        };
        assert!(visible(&old, &old_snapshot, &status));
        assert!(!visible(&new, &old_snapshot, &status));
        assert!(!visible(&old, &fresh_snapshot, &status));
        assert!(visible(&new, &fresh_snapshot, &status));
    }
}
