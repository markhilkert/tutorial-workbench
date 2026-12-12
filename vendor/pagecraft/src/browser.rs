use crate::{
    db::{Database, Outcome},
    sql,
    wal::MemoryLog,
};
use std::cell::RefCell;

#[derive(Default)]
struct Browser {
    db: Database,
    log: MemoryLog,
    input: Vec<u8>,
    output: Vec<u8>,
}

thread_local! { static APP: RefCell<Browser> = RefCell::new(Browser::default()); }

fn quoted(text: &str) -> String {
    let mut out = String::from("\"");
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c < ' ' => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn rows_json(rows: &[crate::row::Row]) -> String {
    format!(
        "[{}]",
        rows.iter()
            .map(|row| format!("{{\"id\":{},\"name\":{}}}", row.id, quoted(&row.name)))
            .collect::<Vec<_>>()
            .join(",")
    )
}

impl Browser {
    fn render(&mut self, sql_text: &str, result: Result<Outcome, String>) {
        let (ok, result) = match result {
            Ok(result) => (true, result),
            Err(error) => (
                false,
                Outcome {
                    message: error,
                    ..Outcome::default()
                },
            ),
        };
        let pages = self
            .db
            .state()
            .heap
            .pages
            .iter()
            .map(|page| {
                let bytes = page
                    .bytes
                    .iter()
                    .map(|b| b.to_string())
                    .collect::<Vec<_>>()
                    .join(",");
                format!(
                    "{{\"lower\":{},\"upper\":{},\"slots\":{},\"bytes\":[{}]}}",
                    page.lower(),
                    page.upper(),
                    page.slots(),
                    bytes
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        let all_rows = self
            .db
            .state()
            .heap
            .rows()
            .unwrap_or_default()
            .into_iter()
            .map(|(_, row)| row)
            .collect::<Vec<_>>();
        self.output = format!(
            "{{\"ok\":{ok},\"message\":{},\"plan\":{},\"rows\":{},\"allRows\":{},\"heapPages\":{},\"indexNodes\":{},\"rowsChecked\":{},\"pages\":[{}],\"inTransaction\":{},\"aborted\":{},\"indexed\":{},\"walBytes\":{},\"tokens\":{},\"ast\":{},\"tree\":{}}}",
            quoted(&result.message), quoted(&result.plan), rows_json(&result.rows), rows_json(&all_rows),
            result.heap_pages, result.index_nodes, result.rows_checked, pages, self.db.in_transaction(), self.db.is_aborted(),
            self.db.state().index.is_some(), self.log.bytes.len(),
            quoted(&format!("{:?}", sql::lex(sql_text))), quoted(&format!("{:?}", sql::parse(sql_text))),
            quoted(&format!("{:#?}", self.db.state().index))
        ).into_bytes();
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn input_clear() {
    APP.with(|app| app.borrow_mut().input.clear());
}

#[unsafe(no_mangle)]
pub extern "C" fn input_push(byte: u32) {
    APP.with(|app| app.borrow_mut().input.push(byte as u8));
}

#[unsafe(no_mangle)]
pub extern "C" fn run_sql() {
    APP.with(|app| {
        let mut app = app.borrow_mut();
        let sql = String::from_utf8(app.input.clone()).unwrap_or_default();
        let Browser { db, log, .. } = &mut *app;
        let result = db.execute(&sql, log);
        app.render(&sql, result);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn reset_db() {
    APP.with(|app| *app.borrow_mut() = Browser::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn crash_recover() {
    APP.with(|app| {
        let mut app = app.borrow_mut();
        let result = match Database::recover(&app.log.bytes) {
            Ok((db, valid)) => {
                app.db = db;
                app.log.bytes.truncate(valid);
                Ok(Outcome {
                    message: "Recovered committed WAL; discarded the open transaction".into(),
                    ..Outcome::default()
                })
            }
            Err(error) => Err(error),
        };
        app.render("", result);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn recover_bytes() {
    APP.with(|app| {
        let mut app = app.borrow_mut();
        let result = match Database::recover(&app.input) {
            Ok((db, valid)) => {
                app.db = db;
                app.log.bytes = app.input[..valid].to_vec();
                Ok(Outcome {
                    message: format!("Recovered {valid} complete WAL bytes"),
                    ..Outcome::default()
                })
            }
            Err(error) => Err(error),
        };
        app.render("", result);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn output_len() -> usize {
    APP.with(|app| app.borrow().output.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn output_byte(index: usize) -> u32 {
    APP.with(|app| app.borrow().output.get(index).copied().unwrap_or(0) as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn wal_len() -> usize {
    APP.with(|app| app.borrow().log.bytes.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn wal_byte(index: usize) -> u32 {
    APP.with(|app| app.borrow().log.bytes.get(index).copied().unwrap_or(0) as u32)
}
