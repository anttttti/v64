//! Code worth compiling, known from an earlier run. A machine restored from a
//! saved state has none of its compiled code: every page is interpreted for
//! HOT instructions again, compiled, and compiled again as more entries turn
//! up. A run can write down which pages it compiled, by a hash of their bytes,
//! and the entries they were compiled with (x64_hints_export); a later run
//! that is given this list (x64_hints_load) compiles such a page at its first
//! instruction, with all of these entries. A page the list does not have, or
//! whose bytes differ, is treated as without a list.
//!
//! The list: for each page its hash (u64), the number of entries (u16) and
//! the entries' offsets (u16 each), little-endian.

use std::collections::HashMap;

pub type Entries = [u64; 64];
/// the pages compiled in this run
static mut LEARNED: Option<HashMap<u64, Entries>> = None;
/// the list this run was given
static mut HINTS: Option<HashMap<u64, Entries>> = None;
static mut HINT_BUFFER: Vec<u8> = Vec::new();
static mut HINT_HITS: u32 = 0;
/// (code that a program writes as it runs is new each time: no endless list)
const MAX_LEARNED: usize = 65536;

unsafe fn learned() -> &'static mut HashMap<u64, Entries> { (*(&raw mut LEARNED)).get_or_insert_with(HashMap::new) }

/// Eight bytes at a time: every page is hashed once before its first compile
pub fn page_hash(bytes: &[u8]) -> u64 {
    let mut hash = 0xCBF29CE484222325u64;
    for word in bytes.chunks_exact(8) {
        hash = (hash ^ u64::from_le_bytes(word.try_into().unwrap())).wrapping_mul(0x9E3779B97F4A7C15);
        hash ^= hash >> 29;
    }
    hash
}
pub unsafe fn learn(bytes: &[u8], entries: &[u16]) {
    let learned = learned();
    let hash = page_hash(bytes);
    if learned.len() >= MAX_LEARNED && !learned.contains_key(&hash) {
        return;
    }
    let known = learned.entry(hash).or_insert([0; 64]);
    for &o in entries.iter().filter(|&&o| o < 4096) {
        known[o as usize / 64] |= 1 << (o % 64);
    }
}
pub unsafe fn any() -> bool { (*(&raw const HINTS)).is_some() }
pub unsafe fn find(bytes: &[u8]) -> Option<Entries> {
    let found = (*(&raw const HINTS)).as_ref()?.get(&page_hash(bytes)).copied();
    HINT_HITS += found.is_some() as u32;
    found
}

/// Writes the list to the buffer and returns its length
#[no_mangle]
pub unsafe fn x64_hints_export() -> u32 {
    let out = &mut *(&raw mut HINT_BUFFER);
    out.clear();
    for (hash, entries) in learned().iter() {
        let offsets: Vec<u16> = (0..4096u16)
            .filter(|&o| entries[o as usize / 64] >> (o % 64) & 1 != 0)
            .collect();
        out.extend_from_slice(&hash.to_le_bytes());
        out.extend_from_slice(&(offsets.len() as u16).to_le_bytes());
        offsets.iter().for_each(|o| out.extend_from_slice(&o.to_le_bytes()));
    }
    out.len() as u32
}
/// The address of a buffer of `length` bytes: for a list to load, and with 0
/// for the one just exported
#[no_mangle]
pub unsafe fn x64_hints_buffer(length: u32) -> u32 {
    let buffer = &mut *(&raw mut HINT_BUFFER);
    if length != 0 {
        buffer.clear();
        buffer.resize(length as usize, 0);
    }
    buffer.as_ptr() as u32
}
/// Takes the list in the buffer, added to one loaded before; the number of
/// pages now known. A list that is cut off ends at its last whole page.
#[no_mangle]
pub unsafe fn x64_hints_load() -> u32 {
    let buffer = std::mem::take(&mut *(&raw mut HINT_BUFFER));
    let hints = (*(&raw mut HINTS)).get_or_insert_with(HashMap::new);
    let mut rest = &buffer[..];
    while rest.len() >= 10 {
        let hash = u64::from_le_bytes(rest[..8].try_into().unwrap());
        let count = u16::from_le_bytes(rest[8..10].try_into().unwrap()) as usize;
        let Some(offsets) = rest[10..].get(..count * 2)
        else {
            break;
        };
        let entries = hints.entry(hash).or_insert([0; 64]);
        for o in offsets.chunks_exact(2) {
            let o = u16::from_le_bytes([o[0], o[1]]) & 4095;
            entries[o as usize / 64] |= 1 << (o % 64);
        }
        rest = &rest[10 + count * 2..];
    }
    hints.len() as u32
}
/// Pages compiled at their first instruction
#[no_mangle]
pub unsafe fn x64_hints_hits() -> u32 { HINT_HITS }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_survives_export_and_load() {
        unsafe {
            let (a, b) = ([1u8; 4096], [2u8; 4096]);
            learn(&a, &[0, 64, 4095, 0x8010]);
            learn(&a, &[7]);
            learn(&b, &[16]);
            assert!(find(&a).is_none());
            let length = x64_hints_export();
            assert_eq!(length, 10 + 8 + 10 + 2);
            assert_eq!(x64_hints_load(), 2);
            let found = find(&a).unwrap();
            assert_eq!(found.iter().map(|w| w.count_ones()).sum::<u32>(), 4);
            assert_eq!((found[0] & 0x81, found[1], found[63] >> 63), (0x81, 1, 1));
            assert!(find(&[3u8; 4096]).is_none());
        }
    }
}
