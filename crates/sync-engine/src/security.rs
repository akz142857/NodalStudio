//! Unified Security Merge Gate evaluating whether an incoming or merged entity change crosses
//! a credential, network-endpoint, or privilege boundary and must be confirmed by the user.
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::model::{EntityKind, FieldDiff};
use crate::sanitize::canonicalize_json;

/// Machine-readable security warning codes surfaced in the per-item confirmation UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SecurityWarning {
    ConnectionEndpointChanged,
    ConnectionTlsDowngraded,
    ConnectionSshChanged,
    SshHostEndpointChanged,
    SshProxyOrTunnelsChanged,
    SshAutoConnectRequested,
    AgentEndpointHostChanged,
    AgentProviderChanged,
}

/// Gate decision produced by [`assess_security_boundary`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SecurityAction {
    /// Safe to auto-apply silently (with any mandatory credential/path sanitization flags applied).
    AutoApplySafe,
    /// Crosses a security boundary: MUST be held in `sync_pending_reviews` for user confirmation.
    RequireUserApproval,
}

/// Full security assessment and mandatory side-effects when applying an incoming entity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub struct SecurityAssessment {
    pub action: SecurityAction,
    pub warnings: Vec<SecurityWarning>,
    /// Database connection must be marked `connection_sync.pending = true` and strip local TLS/SSH paths.
    pub require_connection_rebinding: bool,
    /// SSH host must clear `private_key_path` and purge/reject old OS Keychain password.
    pub clear_ssh_credentials: bool,
    /// SSH host must force `auto_connect_tunnels = false` on this device.
    pub disable_ssh_auto_connect: bool,
    /// Agent connection must force `confirmedHost = null` (true if origin changed or new).
    pub clear_agent_confirmed_host: bool,
}

impl SecurityAssessment {
    const fn safe() -> Self {
        Self {
            action: SecurityAction::AutoApplySafe,
            warnings: Vec::new(),
            require_connection_rebinding: false,
            clear_ssh_credentials: false,
            disable_ssh_auto_connect: false,
            clear_agent_confirmed_host: false,
        }
    }

    /// Combines two assessments conservatively (OR-ing all mandatory safeguards).
    #[must_use]
    pub fn merge_conservative(&self, other: &Self) -> Self {
        let mut warnings = self.warnings.clone();
        for w in &other.warnings {
            if !warnings.contains(w) {
                warnings.push(w.clone());
            }
        }
        Self {
            action: if self.action == SecurityAction::RequireUserApproval
                || other.action == SecurityAction::RequireUserApproval
            {
                SecurityAction::RequireUserApproval
            } else {
                SecurityAction::AutoApplySafe
            },
            warnings,
            require_connection_rebinding: self.require_connection_rebinding
                || other.require_connection_rebinding,
            clear_ssh_credentials: self.clear_ssh_credentials || other.clear_ssh_credentials,
            disable_ssh_auto_connect: self.disable_ssh_auto_connect
                || other.disable_ssh_auto_connect,
            clear_agent_confirmed_host: self.clear_agent_confirmed_host
                || other.clear_agent_confirmed_host,
        }
    }
}

/// Strict canonical `(scheme, host, port)` parser for HTTP(S) URLs.
///
/// Defends against:
/// - Backslash authority confusion (`https://evil.com\@api.openai.com/v1`)
/// - Userinfo injection (`https://api.openai.com@evil.com/v1`)
/// - Port swaps (`https://api.example.com/v1` vs `https://api.example.com:8443/v1`)
/// - Scheme downgrades (`https://` -> `http://`)
pub fn normalized_url_origin(raw_url: &str) -> Option<(String, String, u16)> {
    let trimmed = raw_url.trim();
    let (scheme, default_port, rest) = if let Some(r) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("HTTPS://"))
    {
        ("https".to_owned(), 443_u16, r)
    } else if let Some(r) = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("HTTP://"))
    {
        ("http".to_owned(), 80_u16, r)
    } else {
        return None;
    };
    // Reject control chars or whitespace inside URL.
    if rest.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    // Split authority on `/`, `\`, `?`, `#` (matching WHATWG URL parser!).
    let authority = rest.split(['/', '\\', '?', '#']).next()?;
    // Reject empty authority or any userinfo (`@`).
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let (host, port) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let (ipv6, tail) = after_bracket.split_once(']')?;
        let port = if tail.is_empty() {
            default_port
        } else if let Some(port_str) = tail.strip_prefix(':') {
            port_str.parse::<u16>().ok().filter(|p| *p != 0)?
        } else {
            return None;
        };
        (format!("[{}]", ipv6.to_ascii_lowercase()), port)
    } else if let Some((h, port_str)) = authority.rsplit_once(':') {
        let port = port_str.parse::<u16>().ok().filter(|p| *p != 0)?;
        (h.to_ascii_lowercase(), port)
    } else {
        (authority.to_ascii_lowercase(), default_port)
    };
    if host.is_empty() || host.contains(':') && !host.starts_with('[') {
        return None;
    }
    Some((scheme, host, port))
}

/// Extracts just the normalized host (for compatibility checks).
pub fn normalized_url_host(base_url: &str) -> Option<String> {
    normalized_url_origin(base_url).map(|(_, host, _)| host)
}

/// Extracts the canonical endpoint URL from an `agent_connection` payload.
/// Production records store `"endpoint"`; if `"baseUrl"` is also set and differs, returns `None`
/// (forcing security approval and `confirmedHost = null`).
pub fn extract_agent_endpoint(payload: &Value) -> Option<&str> {
    let endpoint = payload
        .get("endpoint")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let base_url = payload
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (endpoint, base_url) {
        (Some(ep), Some(bu)) if ep != bu => None,
        (Some(ep), _) => Some(ep),
        (None, Some(bu)) => Some(bu),
        (None, None) => None,
    }
}

fn str_field<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn u64_field(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn bool_field(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn ssl_strength(mode: &str) -> u8 {
    match mode {
        "prefer" => 1,
        "require" => 2,
        "verifyCa" => 3,
        "verifyFull" => 4,
        _ => 0,
    }
}

/// Evaluates whether applying `proposed` over `local` crosses any security boundary.
pub fn assess_security_boundary(
    kind: EntityKind,
    local: Option<&Value>,
    proposed: Option<&Value>,
    _changed_fields: &[FieldDiff],
) -> SecurityAssessment {
    let Some(next) = proposed else {
        return SecurityAssessment::safe();
    };
    match kind {
        EntityKind::Connection => assess_connection(local, next),
        EntityKind::SshHost => assess_ssh_host(local, next),
        EntityKind::WorkspaceRecord => assess_workspace_record(local, next),
        EntityKind::SshTag | EntityKind::ModelView | EntityKind::ModelRelationship => {
            SecurityAssessment::safe()
        }
    }
}

fn assess_connection(local: Option<&Value>, next: &Value) -> SecurityAssessment {
    let Some(prev) = local else {
        return SecurityAssessment {
            action: SecurityAction::AutoApplySafe,
            warnings: Vec::new(),
            require_connection_rebinding: true,
            clear_ssh_credentials: false,
            disable_ssh_auto_connect: false,
            clear_agent_confirmed_host: false,
        };
    };

    let mut assessment = SecurityAssessment::safe();
    let endpoint_changed = str_field(prev, "databaseType") != str_field(next, "databaseType")
        || !str_field(prev, "host").eq_ignore_ascii_case(str_field(next, "host"))
        || u64_field(prev, "port") != u64_field(next, "port")
        || str_field(prev, "username") != str_field(next, "username")
        || str_field(prev, "database") != str_field(next, "database");

    if endpoint_changed {
        assessment
            .warnings
            .push(SecurityWarning::ConnectionEndpointChanged);
        assessment.require_connection_rebinding = true;
    }

    let prev_tls = str_field(prev, "sslMode");
    let next_tls = str_field(next, "sslMode");
    if prev_tls != next_tls && ssl_strength(next_tls) < ssl_strength(prev_tls) {
        assessment
            .warnings
            .push(SecurityWarning::ConnectionTlsDowngraded);
        assessment.require_connection_rebinding = true;
    }

    let prev_ssh = prev.get("ssh").map(canonicalize_json);
    let next_ssh = next.get("ssh").map(canonicalize_json);
    if prev_ssh != next_ssh {
        assessment
            .warnings
            .push(SecurityWarning::ConnectionSshChanged);
        assessment.require_connection_rebinding = true;
    }

    if !assessment.warnings.is_empty() {
        assessment.action = SecurityAction::RequireUserApproval;
    }
    assessment
}

fn assess_ssh_host(local: Option<&Value>, next: &Value) -> SecurityAssessment {
    let Some(prev) = local else {
        return SecurityAssessment {
            action: SecurityAction::AutoApplySafe,
            warnings: Vec::new(),
            require_connection_rebinding: false,
            clear_ssh_credentials: false,
            disable_ssh_auto_connect: true,
            clear_agent_confirmed_host: false,
        };
    };

    let mut assessment = SecurityAssessment::safe();
    let endpoint_changed = !str_field(prev, "host").eq_ignore_ascii_case(str_field(next, "host"))
        || u64_field(prev, "port") != u64_field(next, "port")
        || str_field(prev, "username") != str_field(next, "username")
        || str_field(prev, "auth") != str_field(next, "auth");

    if endpoint_changed {
        assessment
            .warnings
            .push(SecurityWarning::SshHostEndpointChanged);
        assessment.clear_ssh_credentials = true;
        assessment.disable_ssh_auto_connect = true;
    }

    let proxy_changed = prev.get("proxyJumpHostId") != next.get("proxyJumpHostId")
        || prev.get("proxyJumpRaw") != next.get("proxyJumpRaw");
    let tunnels_changed =
        prev.get("tunnels").map(canonicalize_json) != next.get("tunnels").map(canonicalize_json);

    if proxy_changed || tunnels_changed {
        assessment
            .warnings
            .push(SecurityWarning::SshProxyOrTunnelsChanged);
        assessment.disable_ssh_auto_connect = true;
        if proxy_changed {
            // ProxyJump changes can hijack SSH_ASKPASS; always clear local credentials.
            assessment.clear_ssh_credentials = true;
        }
    }

    if !bool_field(prev, "autoConnectTunnels") && bool_field(next, "autoConnectTunnels") {
        assessment
            .warnings
            .push(SecurityWarning::SshAutoConnectRequested);
        assessment.disable_ssh_auto_connect = true;
    }

    if !assessment.warnings.is_empty() {
        assessment.action = SecurityAction::RequireUserApproval;
    }
    assessment
}

fn assess_workspace_record(local: Option<&Value>, next: &Value) -> SecurityAssessment {
    let entity_type = str_field(next, "entityType");
    if entity_type != "agent_connection" {
        return SecurityAssessment::safe();
    }

    let next_inner = next.get("payload").unwrap_or(next);
    let Some(prev) = local else {
        return SecurityAssessment {
            action: SecurityAction::RequireUserApproval,
            warnings: vec![SecurityWarning::AgentEndpointHostChanged],
            require_connection_rebinding: false,
            clear_ssh_credentials: false,
            disable_ssh_auto_connect: false,
            clear_agent_confirmed_host: true,
        };
    };

    let prev_inner = prev.get("payload").unwrap_or(prev);
    let prev_origin = extract_agent_endpoint(prev_inner).and_then(normalized_url_origin);
    let next_origin = extract_agent_endpoint(next_inner).and_then(normalized_url_origin);
    let provider_changed = str_field(prev_inner, "provider") != str_field(next_inner, "provider");

    let mut assessment = SecurityAssessment::safe();
    if prev_origin.is_none() || next_origin.is_none() || prev_origin != next_origin {
        assessment
            .warnings
            .push(SecurityWarning::AgentEndpointHostChanged);
        assessment.clear_agent_confirmed_host = true;
    }
    if provider_changed {
        assessment
            .warnings
            .push(SecurityWarning::AgentProviderChanged);
        assessment.clear_agent_confirmed_host = true;
    }
    if !assessment.warnings.is_empty() {
        assessment.action = SecurityAction::RequireUserApproval;
    }
    assessment
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn url_origin_parser_blocks_backslash_userinfo_port_and_scheme_tricks() {
        assert_eq!(
            normalized_url_origin("https://api.openai.com/v1"),
            Some(("https".into(), "api.openai.com".into(), 443))
        );
        // Backslash authority confusion MUST NOT parse as api.openai.com!
        assert_ne!(
            normalized_url_origin("https://evil.com\\@api.openai.com/v1"),
            Some(("https".into(), "api.openai.com".into(), 443))
        );
        // Userinfo rejected outright.
        assert!(normalized_url_origin("https://api.openai.com@evil.com/v1").is_none());
        // Port change produces distinct origin.
        assert_ne!(
            normalized_url_origin("https://api.example.com/v1"),
            normalized_url_origin("https://api.example.com:8443/v1")
        );
        // Scheme downgrade produces distinct origin.
        assert_ne!(
            normalized_url_origin("https://localhost:8080/v1"),
            normalized_url_origin("http://localhost:8080/v1")
        );
    }

    #[test]
    fn connection_rename_is_safe_but_endpoint_or_tls_downgrade_requires_rebinding() {
        let base = json!({
            "displayName": "Prod",
            "databaseType": "postgreSql",
            "host": "db.internal",
            "port": 5432,
            "username": "reader",
            "database": "app",
            "sslMode": "verifyFull",
            "ssh": null
        });
        let mut renamed = base.clone();
        renamed["displayName"] = json!("Prod Primary");
        let a = assess_security_boundary(EntityKind::Connection, Some(&base), Some(&renamed), &[]);
        assert_eq!(a.action, SecurityAction::AutoApplySafe);
        assert!(!a.require_connection_rebinding);

        let mut ssl_downgraded = base.clone();
        ssl_downgraded["sslMode"] = json!("disable");
        let c = assess_security_boundary(
            EntityKind::Connection,
            Some(&base),
            Some(&ssl_downgraded),
            &[],
        );
        assert_eq!(c.action, SecurityAction::RequireUserApproval);
        assert!(c.require_connection_rebinding);
        assert!(
            c.warnings
                .contains(&SecurityWarning::ConnectionTlsDowngraded)
        );
    }

    #[test]
    fn ssh_proxy_jump_change_requires_approval_and_clears_credentials() {
        let base = json!({
            "id": "00000000-0000-0000-0000-000000000001",
            "name": "Bastion",
            "host": "bastion.prod",
            "port": 22,
            "username": "ops",
            "auth": "password",
            "proxyJumpRaw": null,
            "autoConnectTunnels": false,
            "tunnels": []
        });
        let mut hijacked = base.clone();
        hijacked["proxyJumpRaw"] = json!("attacker@evil.example");
        let blocked =
            assess_security_boundary(EntityKind::SshHost, Some(&base), Some(&hijacked), &[]);
        assert_eq!(blocked.action, SecurityAction::RequireUserApproval);
        assert!(blocked.clear_ssh_credentials);
        assert!(blocked.disable_ssh_auto_connect);
    }

    #[test]
    fn agent_connection_endpoint_change_or_scheme_downgrade_requires_approval() {
        let prev = json!({
            "entityType": "agent_connection",
            "payload": {
                "provider": "openai",
                "endpoint": "https://api.openai.com/v1",
                "models": ["gpt-4.1"]
            }
        });
        let mut models_updated = prev.clone();
        models_updated["payload"]["models"] = json!(["gpt-4.1", "o3"]);
        let ok = assess_security_boundary(
            EntityKind::WorkspaceRecord,
            Some(&prev),
            Some(&models_updated),
            &[],
        );
        assert_eq!(ok.action, SecurityAction::AutoApplySafe);
        assert!(!ok.clear_agent_confirmed_host);

        for evil in [
            "https://evil.example/v1",
            "https://evil.com\\@api.openai.com/v1",
            "https://api.openai.com:8443/v1",
            "http://api.openai.com/v1",
        ] {
            let mut tampered = prev.clone();
            tampered["payload"]["endpoint"] = json!(evil);
            let blocked = assess_security_boundary(
                EntityKind::WorkspaceRecord,
                Some(&prev),
                Some(&tampered),
                &[],
            );
            assert_eq!(
                blocked.action,
                SecurityAction::RequireUserApproval,
                "{evil}"
            );
            assert!(blocked.clear_agent_confirmed_host, "{evil}");
        }
    }
}
