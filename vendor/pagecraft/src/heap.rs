use crate::{page::Page, row::Row};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tid {
    pub page: usize,
    pub slot: u16,
}

#[derive(Clone, Debug, Default)]
pub struct Heap {
    pub pages: Vec<Page>,
}

impl Heap {
    pub fn insert(&mut self, row: &Row) -> Result<Tid, String> {
        row.encode()?;
        for (page_id, page) in self.pages.iter_mut().enumerate() {
            if let Some(slot) = page.insert(row)? {
                return Ok(Tid {
                    page: page_id,
                    slot,
                });
            }
        }
        let mut page = Page::new();
        let slot = page.insert(row)?.ok_or("row does not fit an empty page")?;
        let tid = Tid {
            page: self.pages.len(),
            slot,
        };
        self.pages.push(page);
        Ok(tid)
    }

    pub fn get(&self, tid: Tid) -> Result<Option<Row>, String> {
        self.pages
            .get(tid.page)
            .ok_or("page out of bounds")?
            .get(tid.slot)
    }

    pub fn rows(&self) -> Result<Vec<(Tid, Row)>, String> {
        let mut rows = Vec::new();
        for (page_id, page) in self.pages.iter().enumerate() {
            for slot in 0..page.slots() {
                if let Some(row) = page.get(slot as u16)? {
                    rows.push((
                        Tid {
                            page: page_id,
                            slot: slot as u16,
                        },
                        row,
                    ));
                }
            }
        }
        Ok(rows)
    }

    pub fn delete(&mut self, tid: Tid) -> Result<(), String> {
        self.pages
            .get_mut(tid.page)
            .ok_or("page out of bounds")?
            .delete(tid.slot)
    }

    pub fn vacuum(&mut self) -> Result<(), String> {
        let mut compacted = Self::default();
        for (_, row) in self.rows()? {
            compacted.insert(&row)?;
        }
        *self = compacted;
        Ok(())
    }
}
