//! The one-time code that opens `/setup` on a Brain Locker.

use rand::rand_core::UnwrapErr;
use rand::rngs::SysRng;
use rand::RngExt;

/// Readable, unambiguous alphabet (no 0/o/1/l/i): 31 symbols ≈ 5 bits each.
const ALPHABET: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
const GROUPS: usize = 8;
const GROUP_LEN: usize = 5;

/// 40 symbols (~198 bits) straight from the operating system's secure random
/// source, in groups of five. The Worker ignores a `SETUP_CODE` under 32
/// characters.
pub fn generate() -> String {
    let mut rng = UnwrapErr(SysRng);
    (0..GROUPS)
        .map(|_| {
            (0..GROUP_LEN)
                .map(|_| ALPHABET[rng.random_range(0..ALPHABET.len())] as char)
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("-")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_well_formed_long_enough_and_unique() {
        let codes = [generate(), generate()];
        assert_ne!(codes[0], codes[1]);
        for code in &codes {
            assert!(code.len() >= 32, "the Worker ignores shorter ones");
            let groups: Vec<&str> = code.split('-').collect();
            assert_eq!(groups.len(), GROUPS);
            for group in groups {
                assert_eq!(group.len(), GROUP_LEN);
                assert!(group.bytes().all(|c| ALPHABET.contains(&c)));
            }
        }
    }
}
