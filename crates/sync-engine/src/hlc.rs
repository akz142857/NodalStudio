//! Hybrid Logical Clock (HLC) for causal ordering resilient to multi-device clock skew.
use std::cmp::Ordering;
use std::fmt;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// A deterministic Hybrid Logical Clock timestamp ordered by `(wall_ms, logical, device_id)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HlcTimestamp {
    pub wall_ms: u64,
    pub logical: u32,
    pub device_id: Uuid,
}

impl HlcTimestamp {
    /// Zero/epoch timestamp useful as a lower bound.
    pub const fn zero(device_id: Uuid) -> Self {
        Self {
            wall_ms: 0,
            logical: 0,
            device_id,
        }
    }

    /// Encodes this timestamp into a fixed-width ASCII string whose lexicographic order
    /// matches `Ord` (suitable for filenames and `SQLite` `TEXT` columns).
    pub fn to_sortable_string(self) -> String {
        format!(
            "{:016x}-{:08x}-{}",
            self.wall_ms,
            self.logical,
            self.device_id.simple()
        )
    }

    /// Parses a timestamp produced by [`Self::to_sortable_string`].
    pub fn from_sortable_str(raw: &str) -> Option<Self> {
        let mut parts = raw.split('-');
        let wall_hex = parts.next()?;
        let logical_hex = parts.next()?;
        let device_hex = parts.next()?;
        if parts.next().is_some()
            || wall_hex.len() != 16
            || logical_hex.len() != 8
            || device_hex.len() != 32
        {
            return None;
        }
        let wall_ms = u64::from_str_radix(wall_hex, 16).ok()?;
        let logical = u32::from_str_radix(logical_hex, 16).ok()?;
        let device_id = Uuid::parse_str(device_hex).ok()?;
        Some(Self {
            wall_ms,
            logical,
            device_id,
        })
    }
}

impl Ord for HlcTimestamp {
    fn cmp(&self, other: &Self) -> Ordering {
        self.wall_ms
            .cmp(&other.wall_ms)
            .then_with(|| self.logical.cmp(&other.logical))
            .then_with(|| self.device_id.as_bytes().cmp(other.device_id.as_bytes()))
    }
}

impl PartialOrd for HlcTimestamp {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for HlcTimestamp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_sortable_string())
    }
}

/// Stateful per-device HLC generator.
#[derive(Debug, Clone)]
pub struct HlcClock {
    device_id: Uuid,
    last: HlcTimestamp,
}

impl HlcClock {
    /// Creates a clock for `device_id`, optionally initialized from the highest persisted HLC.
    pub fn new(device_id: Uuid, last_seen: Option<HlcTimestamp>) -> Self {
        let last = last_seen.map_or_else(
            || HlcTimestamp::zero(device_id),
            |ts| HlcTimestamp {
                wall_ms: ts.wall_ms,
                logical: ts.logical,
                device_id,
            },
        );
        Self { device_id, last }
    }

    pub const fn device_id(&self) -> Uuid {
        self.device_id
    }

    pub const fn last(&self) -> HlcTimestamp {
        self.last
    }

    /// Advances the clock using current UTC wall-clock milliseconds.
    pub fn now_tick(&mut self) -> HlcTimestamp {
        let wall_ms = u64::try_from(Utc::now().timestamp_millis().max(0)).unwrap_or(0);
        self.tick_at(wall_ms)
    }

    /// Advances the clock for a local event at `now_ms`, guaranteeing strict monotonicity.
    pub fn tick_at(&mut self, now_ms: u64) -> HlcTimestamp {
        if now_ms > self.last.wall_ms {
            self.last = HlcTimestamp {
                wall_ms: now_ms,
                logical: 0,
                device_id: self.device_id,
            };
        } else {
            self.last = HlcTimestamp {
                wall_ms: self.last.wall_ms,
                logical: self.last.logical.saturating_add(1),
                device_id: self.device_id,
            };
        }
        self.last
    }

    /// Updates the local clock upon receiving a `remote` timestamp, guaranteeing that any
    /// subsequent local tick is causally greater than `remote`.
    pub fn observe(&mut self, remote: HlcTimestamp, now_ms: u64) -> HlcTimestamp {
        let max_wall = now_ms.max(self.last.wall_ms).max(remote.wall_ms);
        let logical = if max_wall == self.last.wall_ms && max_wall == remote.wall_ms {
            self.last.logical.max(remote.logical).saturating_add(1)
        } else if max_wall == self.last.wall_ms {
            self.last.logical.saturating_add(1)
        } else if max_wall == remote.wall_ms {
            remote.logical.saturating_add(1)
        } else {
            0
        };
        self.last = HlcTimestamp {
            wall_ms: max_wall,
            logical,
            device_id: self.device_id,
        };
        self.last
    }

    /// Observes a remote timestamp using current UTC wall-clock milliseconds.
    pub fn observe_now(&mut self, remote: HlcTimestamp) -> HlcTimestamp {
        let wall_ms = u64::try_from(Utc::now().timestamp_millis().max(0)).unwrap_or(0);
        self.observe(remote, wall_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sortable_roundtrip_preserves_total_order() {
        let dev_a = Uuid::from_u128(1);
        let dev_b = Uuid::from_u128(2);
        let ts1 = HlcTimestamp {
            wall_ms: 1_700_000_000_000,
            logical: 0,
            device_id: dev_a,
        };
        let ts2 = HlcTimestamp {
            wall_ms: 1_700_000_000_000,
            logical: 0,
            device_id: dev_b,
        };
        let ts3 = HlcTimestamp {
            wall_ms: 1_700_000_000_000,
            logical: 1,
            device_id: dev_a,
        };
        let ts4 = HlcTimestamp {
            wall_ms: 1_700_000_000_001,
            logical: 0,
            device_id: dev_a,
        };

        let ordered = [ts1, ts2, ts3, ts4];
        for pair in ordered.windows(2) {
            assert!(pair[0] < pair[1]);
            assert!(pair[0].to_sortable_string() < pair[1].to_sortable_string());
        }
        for ts in ordered {
            assert_eq!(
                HlcTimestamp::from_sortable_str(&ts.to_sortable_string()),
                Some(ts)
            );
        }
    }

    #[test]
    fn clock_remains_monotonic_under_backward_and_skewed_remote_clocks() {
        let dev_a = Uuid::from_u128(10);
        let dev_b = Uuid::from_u128(20);
        let mut clock = HlcClock::new(dev_a, None);

        let t1 = clock.tick_at(5_000);
        let t2 = clock.tick_at(4_000); // local clock jumped backward
        assert!(t2 > t1);
        assert_eq!(t2.wall_ms, 5_000);
        assert_eq!(t2.logical, 1);

        let remote_future = HlcTimestamp {
            wall_ms: 9_000,
            logical: 7,
            device_id: dev_b,
        };
        let t3 = clock.observe(remote_future, 5_100);
        assert!(t3 > remote_future);
        assert!(t3 > t2);
        assert_eq!(t3.wall_ms, 9_000);
        assert_eq!(t3.logical, 8);
    }
}
