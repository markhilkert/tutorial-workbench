use crate::heap::Tid;

const MAX_KEYS: usize = 4;

#[derive(Clone, Debug)]
enum Node {
    Leaf(Vec<(u32, Tid)>),
    Branch { keys: Vec<u32>, children: Vec<Node> },
}

#[derive(Clone, Debug)]
pub struct BPlusTree {
    root: Node,
}

impl Default for BPlusTree {
    fn default() -> Self {
        Self {
            root: Node::Leaf(Vec::new()),
        }
    }
}

impl BPlusTree {
    pub fn insert(&mut self, key: u32, tid: Tid) {
        if let Some((separator, right)) = self.root.insert(key, tid) {
            let left = std::mem::replace(&mut self.root, Node::Leaf(Vec::new()));
            self.root = Node::Branch {
                keys: vec![separator],
                children: vec![left, right],
            };
        }
    }

    pub fn get(&self, key: u32) -> (Option<Tid>, usize) {
        self.root.get(key, 0)
    }
}

impl Node {
    fn get(&self, key: u32, visits: usize) -> (Option<Tid>, usize) {
        match self {
            Self::Leaf(entries) => (
                entries
                    .binary_search_by_key(&key, |entry| entry.0)
                    .ok()
                    .map(|i| entries[i].1),
                visits + 1,
            ),
            Self::Branch { keys, children } => {
                let i = keys.partition_point(|separator| key >= *separator);
                children[i].get(key, visits + 1)
            }
        }
    }

    fn insert(&mut self, key: u32, tid: Tid) -> Option<(u32, Node)> {
        match self {
            Self::Leaf(entries) => {
                let i = entries.partition_point(|entry| entry.0 < key);
                if i < entries.len() && entries[i].0 == key {
                    entries[i].1 = tid;
                    return None;
                }
                entries.insert(i, (key, tid));
                if entries.len() <= MAX_KEYS {
                    return None;
                }
                let right = entries.split_off(entries.len() / 2);
                Some((right[0].0, Self::Leaf(right)))
            }
            Self::Branch { keys, children } => {
                let i = keys.partition_point(|separator| key >= *separator);
                if let Some((separator, right)) = children[i].insert(key, tid) {
                    keys.insert(i, separator);
                    children.insert(i + 1, right);
                }
                if keys.len() <= MAX_KEYS {
                    return None;
                }
                let middle = keys.len() / 2;
                let right_keys = keys.split_off(middle + 1);
                let separator = keys.pop().unwrap();
                let right_children = children.split_off(middle + 1);
                Some((
                    separator,
                    Self::Branch {
                        keys: right_keys,
                        children: right_children,
                    },
                ))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_at_multiple_levels_and_finds_every_key() {
        let mut tree = BPlusTree::default();
        for key in (0..400).rev() {
            tree.insert(
                key,
                Tid {
                    page: key as usize,
                    slot: 0,
                },
            );
        }
        for key in 0..400 {
            let (found, visits) = tree.get(key);
            assert_eq!(found.unwrap().page, key as usize);
            assert!(visits < 10);
        }
        assert_eq!(tree.get(999).0, None);
        tree.insert(10, Tid { page: 888, slot: 1 });
        assert_eq!(tree.get(10).0.unwrap().page, 888);
    }
}
