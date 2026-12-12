use crate::{
    heap::Heap,
    index::BPlusTree,
    row::Row,
    sql::{self, Op, Predicate, Statement},
    wal::{self, CommitLog},
};

#[derive(Clone, Debug, Default)]
pub struct State {
    pub heap: Heap,
    pub index: Option<BPlusTree>,
}

impl State {
    fn rebuild_index(&mut self) -> Result<(), String> {
        if self.index.is_some() {
            let mut tree = BPlusTree::default();
            for (tid, row) in self.heap.rows()? {
                tree.insert(row.id, tid);
            }
            self.index = Some(tree);
        }
        Ok(())
    }

    fn apply(&mut self, statement: &Statement) -> Result<String, String> {
        match statement {
            Statement::Insert(row) => {
                if self.heap.rows()?.iter().any(|(_, old)| old.id == row.id) {
                    return Err(format!("duplicate id {}", row.id));
                }
                let tid = self.heap.insert(row)?;
                if let Some(index) = &mut self.index {
                    index.insert(row.id, tid);
                }
                Ok("INSERT 1".into())
            }
            Statement::Delete(id) => {
                let found = self.heap.rows()?.into_iter().find(|(_, row)| row.id == *id);
                if let Some((tid, _)) = found {
                    self.heap.delete(tid)?;
                    self.rebuild_index()?;
                    Ok("DELETE 1".into())
                } else {
                    Ok("DELETE 0".into())
                }
            }
            Statement::Update { id, name } => {
                let replacement = Row {
                    id: *id,
                    name: name.clone(),
                };
                replacement.encode()?;
                let found = self.heap.rows()?.into_iter().find(|(_, row)| row.id == *id);
                if let Some((tid, _)) = found {
                    self.heap.delete(tid)?;
                    self.heap.insert(&replacement)?;
                    self.rebuild_index()?;
                    Ok("UPDATE 1".into())
                } else {
                    Ok("UPDATE 0".into())
                }
            }
            Statement::CreateIndex => {
                if self.index.is_some() {
                    return Err("the id index already exists".into());
                }
                self.index = Some(BPlusTree::default());
                self.rebuild_index()?;
                Ok("CREATE INDEX".into())
            }
            Statement::Vacuum => {
                self.heap.vacuum()?;
                self.rebuild_index()?;
                Ok("VACUUM: heap rewritten; index rebuilt".into())
            }
            _ => Err("expected a data-changing statement".into()),
        }
    }

    pub fn query(&self, predicate: Predicate, explain: bool) -> Result<Outcome, String> {
        let indexed = self.index.is_some() && matches!(predicate, Predicate::Compare(Op::Eq, _));
        let plan = if indexed {
            "Index Scan → heap lookup"
        } else {
            "Sequential Scan → filter"
        };
        let mut outcome = Outcome {
            message: if explain {
                "EXPLAIN (not executed)".into()
            } else {
                "SELECT".into()
            },
            plan: plan.into(),
            ..Outcome::default()
        };
        if explain {
            return Ok(outcome);
        }
        if let (Some(tree), Predicate::Compare(Op::Eq, key)) = (&self.index, predicate) {
            let (tid, visits) = tree.get(key);
            outcome.index_nodes = visits;
            if let Some(tid) = tid {
                outcome.heap_pages = 1;
                outcome.rows_checked = 1;
                if let Some(row) = self.heap.get(tid)? {
                    outcome.rows.push(row);
                }
            }
        } else {
            outcome.heap_pages = self.heap.pages.len();
            for (_, row) in self.heap.rows()? {
                outcome.rows_checked += 1;
                if predicate.matches(row.id) {
                    outcome.rows.push(row);
                }
            }
        }
        outcome.message = format!("SELECT {}", outcome.rows.len());
        Ok(outcome)
    }
}

#[derive(Default, Debug)]
pub struct Outcome {
    pub message: String,
    pub rows: Vec<Row>,
    pub plan: String,
    pub heap_pages: usize,
    pub index_nodes: usize,
    pub rows_checked: usize,
}

struct Pending {
    state: State,
    statements: Vec<String>,
    aborted: bool,
}

#[derive(Default)]
pub struct Database {
    committed: State,
    pending: Option<Pending>,
    poisoned: bool,
}

impl Database {
    pub fn state(&self) -> &State {
        self.pending
            .as_ref()
            .map_or(&self.committed, |tx| &tx.state)
    }
    pub fn in_transaction(&self) -> bool {
        self.pending.is_some()
    }
    pub fn is_poisoned(&self) -> bool {
        self.poisoned
    }
    pub fn is_aborted(&self) -> bool {
        self.pending.as_ref().is_some_and(|tx| tx.aborted)
    }

    pub fn recover(bytes: &[u8]) -> Result<(Self, usize), String> {
        let (batches, valid_len) = wal::read_frames(bytes)?;
        let mut state = State::default();
        for batch in batches {
            let mut candidate = state.clone();
            for sql in batch {
                candidate.apply(&sql::parse(&sql)?)?;
            }
            state = candidate;
        }
        Ok((
            Self {
                committed: state,
                ..Self::default()
            },
            valid_len,
        ))
    }

    pub fn execute(&mut self, sql: &str, log: &mut impl CommitLog) -> Result<Outcome, String> {
        if self.poisoned {
            return Err("log write failed: restart and recover before continuing".into());
        }
        let result = self.execute_inner(sql, log);
        if result.is_err() {
            if let Some(tx) = &mut self.pending {
                tx.aborted = true;
            }
        }
        result
    }

    fn append(&mut self, statements: &[String], log: &mut impl CommitLog) -> Result<(), String> {
        let bytes = wal::frame(statements)?;
        if let Err(error) = log.append(&bytes) {
            self.poisoned = true;
            return Err(format!(
                "commit outcome uncertain: {error}; restart and recover"
            ));
        }
        Ok(())
    }

    fn execute_inner(
        &mut self,
        sql_text: &str,
        log: &mut impl CommitLog,
    ) -> Result<Outcome, String> {
        let statement = sql::parse(sql_text)?;
        if statement == Statement::Rollback {
            if self.pending.take().is_none() {
                return Err("no transaction is open".into());
            }
            return Ok(Outcome {
                message: "ROLLBACK".into(),
                ..Outcome::default()
            });
        }
        if self.is_aborted() {
            return Err("transaction aborted; run ROLLBACK".into());
        }
        let message = match statement {
            Statement::Begin => {
                if self.pending.is_some() {
                    return Err("a transaction is already open".into());
                }
                self.pending = Some(Pending {
                    state: self.committed.clone(),
                    statements: Vec::new(),
                    aborted: false,
                });
                "BEGIN".into()
            }
            Statement::Commit => {
                let tx = self.pending.as_ref().ok_or("no transaction is open")?;
                let statements = tx.statements.clone();
                if !statements.is_empty() {
                    self.append(&statements, log)?;
                }
                self.committed = self.pending.take().unwrap().state;
                "COMMIT".into()
            }
            Statement::Select { predicate, explain } => {
                return self.state().query(predicate, explain)
            }
            _ => {
                let mut candidate = self.state().clone();
                let message = candidate.apply(&statement)?;
                if let Some(tx) = &mut self.pending {
                    tx.state = candidate;
                    tx.statements.push(sql_text.into());
                } else {
                    self.append(&[sql_text.into()], log)?;
                    self.committed = candidate;
                }
                message
            }
        };
        Ok(Outcome {
            message,
            ..Outcome::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wal::MemoryLog;

    #[test]
    fn transactions_recovery_and_index_survive_updates_and_vacuum() {
        let mut db = Database::default();
        let mut log = MemoryLog::default();
        for sql in [
            "BEGIN",
            "INSERT INTO users VALUES (7, 'Ada')",
            "INSERT INTO users VALUES (8, 'Lin')",
            "CREATE INDEX users_id ON users (id)",
            "COMMIT",
            "UPDATE users SET name = 'Grace' WHERE id = 7",
            "DELETE FROM users WHERE id = 8",
            "VACUUM",
        ] {
            db.execute(sql, &mut log).unwrap();
        }
        let (mut recovered, valid) = Database::recover(&log.bytes).unwrap();
        assert_eq!(valid, log.bytes.len());
        let result = recovered
            .execute("SELECT * FROM users WHERE id = 7", &mut log)
            .unwrap();
        assert_eq!(
            result.rows,
            vec![Row {
                id: 7,
                name: "Grace".into()
            }]
        );
        assert!(result.index_nodes > 0);
        assert_eq!(result.heap_pages, 1);
        recovered.execute("BEGIN", &mut log).unwrap();
        recovered
            .execute("DELETE FROM users WHERE id = 7", &mut log)
            .unwrap();
        recovered.execute("ROLLBACK", &mut log).unwrap();
        assert_eq!(recovered.state().heap.rows().unwrap().len(), 1);
    }

    #[test]
    fn errors_abort_an_explicit_transaction_and_leave_committed_state_intact() {
        let mut db = Database::default();
        let mut log = MemoryLog::default();
        db.execute("BEGIN", &mut log).unwrap();
        db.execute("INSERT INTO users VALUES (1, 'A')", &mut log)
            .unwrap();
        assert!(db
            .execute("INSERT INTO users VALUES (1, 'B')", &mut log)
            .is_err());
        assert!(db.execute("COMMIT", &mut log).is_err());
        assert!(log.bytes.is_empty());
        db.execute("ROLLBACK", &mut log).unwrap();
        assert!(db.state().heap.rows().unwrap().is_empty());
    }

    #[test]
    fn failed_durability_never_acknowledges_commit() {
        struct BrokenLog;
        impl CommitLog for BrokenLog {
            fn append(&mut self, _: &[u8]) -> Result<(), String> {
                Err("disk full".into())
            }
        }
        let mut db = Database::default();
        assert!(db
            .execute("INSERT INTO users VALUES (1, 'A')", &mut BrokenLog)
            .is_err());
        assert!(db.state().heap.rows().unwrap().is_empty());
        assert!(db.is_poisoned());
    }

    #[test]
    fn indexed_and_scanned_results_agree_for_many_keys() {
        let mut db = Database::default();
        let mut log = MemoryLog::default();
        for id in 0..100 {
            db.execute(
                &format!("INSERT INTO users VALUES ({id}, 'Name')"),
                &mut log,
            )
            .unwrap();
        }
        let before: Vec<_> = (0..110)
            .map(|id| {
                db.state()
                    .query(Predicate::Compare(Op::Eq, id), false)
                    .unwrap()
                    .rows
            })
            .collect();
        db.execute("CREATE INDEX users_id ON users (id)", &mut log)
            .unwrap();
        for (id, rows) in before.into_iter().enumerate() {
            assert_eq!(
                db.state()
                    .query(Predicate::Compare(Op::Eq, id as u32), false)
                    .unwrap()
                    .rows,
                rows
            );
        }
    }
}
