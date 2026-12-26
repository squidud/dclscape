//! Room for the tiles' vertices and indices in a few big buffers. A buffer takes at least 64 KB
//! of the card's memory, and most tiles need less than a third of that: with a buffer or two for
//! each of 25,000 tiles, gigabytes went to nothing and the card counted as full.

use std::collections::BTreeMap;

const BLOCK: u64 = 32 << 20;
/// a whole number of vertices (24 bytes) and of indices, so that both can be counted from a block's start
pub const ALIGN: u64 = 48;

struct Block {
    buf: wgpu::Buffer,
    size: u64,
    /// free ranges: start -> length
    free: BTreeMap<u64, u64>,
    used: u64,
    /// no free range is longer than this
    longest: u64,
}

/// a range of one block
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Range {
    block: u32,
    pub at: u64,
    len: u64,
}

#[derive(Default)]
pub struct Arena {
    blocks: BTreeMap<u32, Block>,
    next: u32,
}

impl Arena {
    pub fn buffer(&self, r: &Range) -> &wgpu::Buffer {
        &self.blocks[&r.block].buf
    }

    pub fn take(&mut self, len: u64, make: impl Fn(u64) -> wgpu::Buffer) -> Range {
        let len = len.max(1).next_multiple_of(ALIGN);
        for (id, b) in &mut self.blocks {
            if let Some(at) = b.take(len) { return Range { block: *id, at, len }; }
        }
        let size = len.max(BLOCK);
        let mut b = Block { buf: make(size), size, free: BTreeMap::from([(0, size)]), used: 0, longest: size };
        let at = b.take(len).unwrap();
        let id = self.next;
        self.next += 1;
        self.blocks.insert(id, b);
        Range { block: id, at, len }
    }

    /// gives a range back; an empty block goes unless it is the only one
    pub fn give(&mut self, r: Range) {
        let Some(b) = self.blocks.get_mut(&r.block) else { return };
        b.give(r.at, r.len);
        if b.used == 0 && self.blocks.len() > 1 {
            self.blocks.remove(&r.block).unwrap().buf.destroy();
        }
    }

    /// the blocks made since `mark` (they came out broken: the card was full) and all they held
    pub fn forget_since(&mut self, mark: u32) {
        self.blocks.retain(|id, _| *id < mark);
    }
    pub fn mark(&self) -> u32 {
        self.next
    }

    pub fn clear(&mut self) {
        for (_, b) in std::mem::take(&mut self.blocks) { b.buf.destroy(); }
    }

    /// bytes held but not in use
    pub fn slack(&self) -> u64 {
        self.blocks.values().map(|b| b.size - b.used).sum()
    }
}

impl Block {
    fn take(&mut self, len: u64) -> Option<u64> {
        ranges::take(&mut self.free, &mut self.used, &mut self.longest, len)
    }
    fn give(&mut self, at: u64, len: u64) {
        ranges::give(&mut self.free, &mut self.used, &mut self.longest, at, len)
    }
}

mod ranges {
    use std::collections::BTreeMap;

    pub fn take(free: &mut BTreeMap<u64, u64>, used: &mut u64, longest: &mut u64, len: u64) -> Option<u64> {
        if len > *longest { return None; }
        let mut most = 0;
        let found = free.iter().find_map(|(at, l)| { most = most.max(*l); (*l >= len).then_some((*at, *l)) });
        let Some((at, l)) = found else { *longest = most; return None };
        free.remove(&at);
        if l > len { free.insert(at + len, l - len); }
        *used += len;
        Some(at)
    }

    pub fn give(free: &mut BTreeMap<u64, u64>, used: &mut u64, longest: &mut u64, mut at: u64, mut len: u64) {
        *used -= len;
        if let Some((a, l)) = free.range(..at).next_back().map(|(a, l)| (*a, *l)) {
            if a + l == at { free.remove(&a); at = a; len += l; }
        }
        if let Some(l) = free.remove(&(at + len)) { len += l; }
        free.insert(at, len);
        *longest = (*longest).max(len);
    }
}

#[cfg(test)]
mod tests {
    use super::ranges;
    use std::collections::BTreeMap;

    /// a block without a buffer behind it
    struct Fake { free: BTreeMap<u64, u64>, used: u64, longest: u64 }

    #[test]
    fn ranges_never_overlap_and_all_come_back() {
        // Block's own arithmetic, on a stand-in buffer-less block
        let mut b = Fake { free: BTreeMap::from([(0, 10_000)]), used: 0, longest: 10_000 };
        let take = |b: &mut Fake, len: u64| ranges::take(&mut b.free, &mut b.used, &mut b.longest, len);
        let give = |b: &mut Fake, at: u64, len: u64| ranges::give(&mut b.free, &mut b.used, &mut b.longest, at, len);
        let (mut held, mut x) = (Vec::<(u64, u64)>::new(), 7u64);
        for _ in 0..20_000 {
            x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let len = 16 * (1 + (x >> 40) % 40);
            if (x >> 60) % 2 == 0 || held.is_empty() {
                if let Some(at) = take(&mut b, len) {
                    assert!(at + len <= 10_000 && held.iter().all(|(a, l)| at + len <= *a || a + l <= at));
                    held.push((at, len));
                } else {
                    assert!(b.free.values().all(|l| *l < len));
                }
            } else {
                let (at, len) = held.swap_remove((x >> 20) as usize % held.len());
                give(&mut b, at, len);
            }
            assert_eq!(b.used, held.iter().map(|h| h.1).sum::<u64>());
        }
        for (at, len) in held { give(&mut b, at, len); }
        assert_eq!((b.used, b.free.into_iter().collect::<Vec<_>>()), (0, vec![(0, 10_000)]));
    }
}
