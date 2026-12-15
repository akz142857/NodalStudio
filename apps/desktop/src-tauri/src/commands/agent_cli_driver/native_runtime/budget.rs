//! Adaptive limits on idle children only. Never change authorization, models or worker quotas.
use super::Duration;

#[derive(Clone, Copy, Debug)]
pub(super) struct Budget {
    pub capacity: usize,
    pub prepares: usize,
}

impl Budget {
    pub fn current() -> Self {
        let (memory, pressure) = memory_state();
        Self::for_host(memory, pressure)
    }

    fn for_host(memory: Option<u64>, pressure: bool) -> Self {
        if pressure {
            return Self {
                capacity: 0,
                prepares: 0,
            };
        }
        // Unknown hosts retain the previous conservative defaults.
        let capacity = memory.map_or(3, |bytes| (bytes / (4 << 30)).clamp(1, 6) as usize);
        Self {
            capacity,
            prepares: (capacity / 2).max(1),
        }
    }

    pub fn retention(self, reused: bool) -> Duration {
        if reused {
            Duration::from_mins(self.capacity.min(5) as u64)
        } else {
            Duration::from_secs(90)
        }
    }
}

#[cfg(target_os = "macos")]
fn memory_state() -> (Option<u64>, bool) {
    use std::sync::OnceLock;
    use sysctl::{Ctl, Sysctl};
    fn read(name: &str) -> Option<u64> {
        Ctl::new(name).ok()?.value_string().ok()?.parse().ok()
    }
    static RAM: OnceLock<Option<u64>> = OnceLock::new();
    (
        *RAM.get_or_init(|| read("hw.memsize")),
        read("kern.memorystatus_vm_pressure_level").is_some_and(|n| n > 1),
    )
}

#[cfg(target_os = "linux")]
fn memory_state() -> (Option<u64>, bool) {
    let info = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let read = |key: &str| {
        info.lines()
            .find_map(|line| line.strip_prefix(key))?
            .split_whitespace()
            .next()?
            .parse::<u64>()
            .ok()?
            .checked_mul(1024)
    };
    let total = read("MemTotal:");
    (
        total,
        read("MemAvailable:")
            .zip(total)
            .is_some_and(|(free, total)| free < total / 10),
    )
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn memory_state() -> (Option<u64>, bool) {
    (None, false)
}

#[test]
fn pressure_releases_only_spare_capacity() {
    let small = Budget::for_host(Some(4 << 30), false);
    let large = Budget::for_host(Some(64 << 30), false);
    assert_eq!(small.capacity, 1);
    assert!(large.capacity > small.capacity && large.prepares > small.prepares);
    assert!(large.retention(true) > large.retention(false));
    assert_eq!(Budget::for_host(None, false).capacity, 3);
    let critical = Budget::for_host(Some(64 << 30), true);
    assert_eq!((critical.capacity, critical.prepares), (0, 0));
}
