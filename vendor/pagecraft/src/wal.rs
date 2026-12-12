const MAGIC: &[u8; 4] = b"WAL1";
const HEADER: usize = 12;
const MAX_FRAME: usize = 1024 * 1024;

pub trait CommitLog {
    fn append(&mut self, frame: &[u8]) -> Result<(), String>;
}

#[derive(Default)]
pub struct MemoryLog {
    pub bytes: Vec<u8>,
}

impl CommitLog for MemoryLog {
    fn append(&mut self, frame: &[u8]) -> Result<(), String> {
        self.bytes.extend_from_slice(frame);
        Ok(())
    }
}

fn checksum(bytes: &[u8]) -> u32 {
    bytes.iter().fold(2166136261, |hash, byte| {
        (hash ^ u32::from(*byte)).wrapping_mul(16777619)
    })
}

pub fn frame(statements: &[String]) -> Result<Vec<u8>, String> {
    let mut payload = Vec::new();
    for statement in statements {
        if payload.len() + 4 + statement.len() > MAX_FRAME {
            return Err("transaction log payload exceeds 1 MiB".into());
        }
        payload.extend_from_slice(&(statement.len() as u32).to_le_bytes());
        payload.extend_from_slice(statement.as_bytes());
    }
    let mut bytes = Vec::with_capacity(HEADER + payload.len());
    bytes.extend_from_slice(MAGIC);
    bytes.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    bytes.extend_from_slice(&checksum(&payload).to_le_bytes());
    bytes.extend_from_slice(&payload);
    Ok(bytes)
}

pub fn read_frames(bytes: &[u8]) -> Result<(Vec<Vec<String>>, usize), String> {
    let mut pos = 0;
    let mut batches = Vec::new();
    while bytes.len() - pos >= HEADER {
        if &bytes[pos..pos + 4] != MAGIC {
            return Err("bad WAL magic; refusing recovery".into());
        }
        let len = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
        if len > MAX_FRAME {
            return Err("invalid WAL frame length".into());
        }
        let end = pos + HEADER + len;
        if end > bytes.len() {
            break;
        }
        let expected = u32::from_le_bytes(bytes[pos + 8..pos + 12].try_into().unwrap());
        let payload = &bytes[pos + HEADER..end];
        if checksum(payload) != expected {
            return Err("WAL checksum mismatch; refusing recovery".into());
        }
        let mut cursor = 0;
        let mut batch = Vec::new();
        while cursor < payload.len() {
            if cursor + 4 > payload.len() {
                return Err("bad statement length in WAL".into());
            }
            let size = u32::from_le_bytes(payload[cursor..cursor + 4].try_into().unwrap()) as usize;
            cursor += 4;
            let statement = payload
                .get(cursor..cursor + size)
                .ok_or("truncated statement in WAL")?;
            batch.push(
                std::str::from_utf8(statement)
                    .map_err(|_| "non-UTF-8 WAL")?
                    .to_owned(),
            );
            cursor += size;
        }
        batches.push(batch);
        pos = end;
    }
    Ok((batches, pos))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_torn_final_transaction_never_becomes_a_partial_commit() {
        let a = frame(&["INSERT INTO users VALUES (1, 'A')".into()]).unwrap();
        let b = frame(&[
            "INSERT INTO users VALUES (2, 'B')".into(),
            "DELETE FROM users WHERE id = 1".into(),
        ])
        .unwrap();
        for cut in 0..b.len() {
            let mut bytes = a.clone();
            bytes.extend_from_slice(&b[..cut]);
            let (batches, valid) = read_frames(&bytes).unwrap();
            assert_eq!(batches.len(), 1);
            assert_eq!(valid, a.len());
        }
        let mut corrupt = a;
        *corrupt.last_mut().unwrap() ^= 1;
        assert!(read_frames(&corrupt).is_err());
    }
}
