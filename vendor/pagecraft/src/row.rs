pub const MAX_NAME_BYTES: usize = 120;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    pub id: u32,
    pub name: String,
}

impl Row {
    pub fn encode(&self) -> Result<Vec<u8>, String> {
        let name = self.name.as_bytes();
        if name.len() > MAX_NAME_BYTES {
            return Err(format!("name exceeds {MAX_NAME_BYTES} UTF-8 bytes"));
        }
        let mut bytes = Vec::with_capacity(6 + name.len());
        bytes.extend_from_slice(&self.id.to_le_bytes());
        bytes.extend_from_slice(&(name.len() as u16).to_le_bytes());
        bytes.extend_from_slice(name);
        Ok(bytes)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() < 6 {
            return Err("truncated row header".into());
        }
        let id = u32::from_le_bytes(bytes[0..4].try_into().unwrap());
        let len = u16::from_le_bytes(bytes[4..6].try_into().unwrap()) as usize;
        if len > MAX_NAME_BYTES || bytes.len() != 6 + len {
            return Err("invalid row length".into());
        }
        let name = std::str::from_utf8(&bytes[6..])
            .map_err(|_| "invalid UTF-8 in row")?
            .to_owned();
        Ok(Self { id, name })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoding_is_explicit_and_round_trips_unicode() {
        let row = Row {
            id: 258,
            name: "Zoë".into(),
        };
        assert_eq!(
            row.encode().unwrap(),
            vec![2, 1, 0, 0, 4, 0, 90, 111, 195, 171]
        );
        assert_eq!(Row::decode(&row.encode().unwrap()).unwrap(), row);
    }

    #[test]
    fn rejects_bad_lengths_and_utf8() {
        for bytes in [
            vec![],
            vec![1, 0, 0, 0, 2, 0, 65],
            vec![1, 0, 0, 0, 1, 0, 255],
        ] {
            assert!(Row::decode(&bytes).is_err());
        }
        assert!(Row {
            id: 0,
            name: "é".repeat(61)
        }
        .encode()
        .is_err());
    }
}
