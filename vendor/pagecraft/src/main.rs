use pagecraft::{db::Database, wal::CommitLog};
use std::{
    fs::{File, OpenOptions},
    io::{self, BufRead, Read, Write},
    path::Path,
};

struct FileLog(File);
impl CommitLog for FileLog {
    fn append(&mut self, frame: &[u8]) -> Result<(), String> {
        self.0
            .write_all(frame)
            .and_then(|_| self.0.sync_all())
            .map_err(|e| e.to_string())
    }
}

fn run() -> Result<(), String> {
    let path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "pagecraft.wal".into());
    let created = !Path::new(&path).exists();
    let mut file = OpenOptions::new()
        .read(true)
        .append(true)
        .create(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    if created {
        file.sync_all().map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            let parent = Path::new(&path)
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            File::open(parent)
                .and_then(|dir| dir.sync_all())
                .map_err(|e| e.to_string())?;
        }
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    let (mut db, valid) = Database::recover(&bytes)?;
    if valid != bytes.len() {
        file.set_len(valid as u64)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        eprintln!(
            "Discarded {} bytes of incomplete WAL tail.",
            bytes.len() - valid
        );
    }
    let mut log = FileLog(file);
    println!("Pagecraft — one process per WAL file. One statement per line; .quit to exit.");
    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let line = line.map_err(|e| e.to_string())?;
        if line.trim() == ".quit" {
            break;
        }
        if line.trim().is_empty() {
            continue;
        }
        match db.execute(&line, &mut log) {
            Ok(result) => {
                for row in result.rows {
                    println!("{} | {}", row.id, row.name);
                }
                println!("{}", result.message);
                if !result.plan.is_empty() {
                    println!(
                        "{}; heap pages: {}; index nodes: {}; rows checked: {}",
                        result.plan, result.heap_pages, result.index_nodes, result.rows_checked
                    );
                }
            }
            Err(error) => {
                eprintln!("ERROR: {error}");
                if db.is_poisoned() {
                    return Err("stopped after an uncertain log write".into());
                }
            }
        }
    }
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("ERROR: {error}");
        std::process::exit(1);
    }
}
