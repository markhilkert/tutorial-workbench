use crate::row::Row;

pub const PAGE_SIZE: usize = 256;
pub const HEADER_SIZE: usize = 8;
pub const SLOT_SIZE: usize = 4;

#[derive(Clone, Debug)]
pub struct Page {
    pub bytes: [u8; PAGE_SIZE],
}

impl Default for Page {
    fn default() -> Self {
        Self::new()
    }
}

impl Page {
    pub fn new() -> Self {
        let mut page = Self {
            bytes: [0; PAGE_SIZE],
        };
        page.bytes[..4].copy_from_slice(b"PGC1");
        page.put_u16(4, HEADER_SIZE as u16);
        page.put_u16(6, PAGE_SIZE as u16);
        page
    }

    fn u16_at(&self, offset: usize) -> u16 {
        u16::from_le_bytes([self.bytes[offset], self.bytes[offset + 1]])
    }

    fn put_u16(&mut self, offset: usize, value: u16) {
        self.bytes[offset..offset + 2].copy_from_slice(&value.to_le_bytes());
    }

    pub fn lower(&self) -> usize {
        self.u16_at(4) as usize
    }
    pub fn upper(&self) -> usize {
        self.u16_at(6) as usize
    }
    pub fn free_space(&self) -> usize {
        self.upper() - self.lower()
    }
    pub fn slots(&self) -> usize {
        (self.lower() - HEADER_SIZE) / SLOT_SIZE
    }

    pub fn insert(&mut self, row: &Row) -> Result<Option<u16>, String> {
        let data = row.encode()?;
        if data.len() + SLOT_SIZE > self.free_space() {
            return Ok(None);
        }
        let slot = self.slots() as u16;
        let offset = self.upper() - data.len();
        let lower = self.lower();
        self.bytes[offset..offset + data.len()].copy_from_slice(&data);
        self.put_u16(lower, offset as u16);
        self.put_u16(lower + 2, data.len() as u16);
        self.put_u16(4, (lower + SLOT_SIZE) as u16);
        self.put_u16(6, offset as u16);
        Ok(Some(slot))
    }

    pub fn get(&self, slot: u16) -> Result<Option<Row>, String> {
        if slot as usize >= self.slots() {
            return Err("slot out of bounds".into());
        }
        let start = HEADER_SIZE + slot as usize * SLOT_SIZE;
        let offset = self.u16_at(start) as usize;
        let len = self.u16_at(start + 2) as usize;
        if len == 0 {
            return Ok(None);
        }
        if offset < self.upper() || offset + len > PAGE_SIZE {
            return Err("corrupt slot".into());
        }
        Row::decode(&self.bytes[offset..offset + len]).map(Some)
    }

    pub fn delete(&mut self, slot: u16) -> Result<(), String> {
        self.get(slot)?;
        self.put_u16(HEADER_SIZE + slot as usize * SLOT_SIZE + 2, 0);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_page_preserves_existing_rows() {
        let mut page = Page::new();
        let row = Row {
            id: 7,
            name: "x".repeat(120),
        };
        assert_eq!(page.insert(&row).unwrap(), Some(0));
        let before = page.bytes;
        assert_eq!(page.insert(&row).unwrap(), None);
        assert_eq!(page.bytes, before);
        assert_eq!(page.get(0).unwrap(), Some(row));
    }

    #[test]
    fn deleting_a_slot_keeps_other_addresses_stable() {
        let mut page = Page::new();
        for id in 0..3 {
            page.insert(&Row {
                id,
                name: "Ada".into(),
            })
            .unwrap();
        }
        let free = page.free_space();
        page.delete(1).unwrap();
        assert_eq!(page.get(1).unwrap(), None);
        assert_eq!(page.get(2).unwrap().unwrap().id, 2);
        assert_eq!(page.free_space(), free);
    }
}
