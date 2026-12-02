//! Deterministic entity-level HLC, 3-way merge, sanitization, and security gate for personal folder sync.
pub mod hlc;
pub mod merge;
pub mod model;
pub mod sanitize;
pub mod security;

pub use hlc::{HlcClock, HlcTimestamp};
pub use merge::{MergeConfig, reconcile_entity, select_entity_heads, three_way_merge_json};
pub use model::{
    Checkpoint, DeltaBatch, EntityBaseState, EntityChange, EntityKind, EntityOp, FieldDiff,
    MergeOutcome, ReviewDecision, ReviewReason,
};
pub use sanitize::{
    canonical_digest, canonicalize_json, sanitize_workspace_payload_inbound,
    sanitize_workspace_payload_outbound, strip_sensitive_json_fields,
};
pub use security::{
    SecurityAction, SecurityAssessment, SecurityWarning, assess_security_boundary,
    extract_agent_endpoint, normalized_url_host, normalized_url_origin,
};
