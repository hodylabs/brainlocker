//! Version comparison for Worker update detection. Only needs to answer "is the
//! deployed version behind the bundled one?".
//!
//! A whole version is six numbers: Brain Locker's, then the upstream release
//! it is built on (`0.1.0.4.2.4`, see docs/FORK.md). Installs from before our own
//! number existed report only upstream's three.

type Version = ([u64; 3], [u64; 3]);

/// Parses three or six dot-separated numbers (ignoring any pre-release/build
/// suffix). Three are upstream's alone, from before 0.1.0, so ours reads as 0.0.0.
/// Returns `None` if it doesn't look like a version at all.
fn parse(v: &str) -> Option<Version> {
    let core = v.trim().split(['-', '+']).next()?;
    let parts: Vec<u64> = core.split('.').map(|p| p.parse().ok()).collect::<Option<_>>()?;
    match parts[..] {
        [a, b, c] => Some(([0; 3], [a, b, c])),
        [a, b, c, d, e, f] => Some(([a, b, c], [d, e, f])),
        _ => None,
    }
}

/// True when `deployed` is a valid version strictly older than `bundled`, our
/// number first and upstream's second.
///
/// An unparseable or absent `deployed` version returns `false`: we never nag
/// about a Worker whose version we can't read. Nor about one that reports only
/// an upstream number newer than ours: updating it would be a downgrade.
pub fn is_behind(deployed: Option<&str>, bundled: &str) -> bool {
    match (deployed.and_then(parse), parse(bundled)) {
        (Some(d), Some(b)) => d < b && (d.0 != [0; 3] || d.1 <= b.1),
        _ => false,
    }
}

/// True when `deployed` is newer than `bundled`, so installing the bundled one
/// would be a downgrade. An unreadable version returns `false`: an update may be
/// the only way to repair a Worker that does not answer.
pub fn is_ahead(deployed: Option<&str>, bundled: &str) -> bool {
    match (deployed.and_then(parse), parse(bundled)) {
        (Some(d), Some(b)) if d.0 == [0; 3] => d.1 > b.1,
        (Some(d), Some(b)) => d > b,
        _ => false,
    }
}

/// True when the update from `deployed` to `bundled` crosses one of upstream's
/// major versions (e.g. 3.7.0 -> 4.0.0), which is what the "what's new" block
/// describes. An unparseable or absent `deployed` version returns `false`: the
/// block needs a known starting point.
pub fn crosses_major(deployed: Option<&str>, bundled: &str) -> bool {
    match (deployed.and_then(parse), parse(bundled)) {
        (Some(d), Some(b)) => d.1[0] < b.1[0],
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BUNDLED: &str = "0.1.0.4.2.4";

    #[test]
    fn our_number_is_compared_first_then_upstreams() {
        assert!(is_behind(Some(BUNDLED), "0.1.1.4.2.4")); // a release of ours, same upstream
        assert!(is_behind(Some(BUNDLED), "0.1.0.4.2.5"));
        assert!(is_behind(Some("0.9.0.4.2.4"), "0.10.0.4.2.4")); // numbers, not text
        assert!(is_behind(Some("0.1.0.4.2.9"), "0.1.0.4.2.10"));
        assert!(is_behind(Some("0.1.0.4.3.0"), "0.2.0.4.2.4"));
    }

    #[test]
    fn equal_or_ahead_is_not_behind() {
        assert!(!is_behind(Some(BUNDLED), BUNDLED));
        assert!(!is_behind(Some("0.1.1.4.2.4"), BUNDLED));
        assert!(!is_behind(Some("0.2.0.4.2.4"), "0.1.0.4.3.0"));
        assert!(!is_behind(Some("0.1.0.4.2.5"), BUNDLED));
    }

    /// An install from before `product_version` reports upstream's number alone.
    /// Read part by part, 4.2.4 would look newer than 0.1.0.4.2.4 for ever.
    #[test]
    fn an_older_install_that_reports_only_upstreams_number_is_offered_the_update() {
        assert!(is_behind(Some("4.2.4"), BUNDLED));
        assert!(is_behind(Some("4.1.0"), BUNDLED));
        assert!(is_behind(Some("3.7.0"), BUNDLED));
        assert!(!is_behind(Some("4.2.5"), BUNDLED), "that would be a downgrade");
        assert!(!is_behind(Some("5.0.0"), BUNDLED), "that would be a downgrade");
    }

    #[test]
    fn only_a_newer_install_is_ahead() {
        for newer in ["0.1.1.4.2.4", "0.2.0.4.1.0", "0.1.0.4.2.5", "4.2.5"] {
            assert!(is_ahead(Some(newer), BUNDLED), "{newer}");
        }
        for not_newer in [Some(BUNDLED), Some("0.1.0.4.2.3"), Some("4.2.4"), Some("junk"), None] {
            assert!(!is_ahead(not_newer, BUNDLED), "{not_newer:?}");
        }
    }

    #[test]
    fn unknown_deployed_version_never_nags() {
        for unknown in [None, Some(""), Some("not-a-version"), Some("4"), Some("0.1.0.4"), Some("0.1.0.4.2.x")] {
            assert!(!is_behind(unknown, BUNDLED), "{unknown:?}");
            assert!(!crosses_major(unknown, BUNDLED), "{unknown:?}");
        }
    }

    #[test]
    fn tolerates_prerelease_and_build_suffixes() {
        assert!(is_behind(Some("0.1.0.4.2.4-beta"), "0.1.0.4.2.5"));
        assert!(!is_behind(Some("0.1.0.4.2.4+build7"), BUNDLED));
    }

    #[test]
    fn crosses_major_looks_at_upstreams_number_only() {
        assert!(crosses_major(Some("3.7.0"), BUNDLED));
        assert!(crosses_major(Some("0.1.0.4.2.4"), "0.2.0.5.0.0"));
        assert!(!crosses_major(Some("0.9.0.4.2.4"), "1.0.0.4.2.4"));
        assert!(!crosses_major(Some("4.0.0"), BUNDLED));
    }
}
