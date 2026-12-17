//! Canonical JSON hashing and recursive inbound/outbound secret & device-path sanitization.
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// Keys that are structurally safe metadata (never raw secrets) and must not be stripped.
const ALLOWED_STRUCTURAL_KEYS: &[&str] = &[
    "auth",
    "authentication",
    "credentialref",
    "hassavedsecret",
    "tokencount",
    "maxtokens",
    "inputtokens",
    "outputtokens",
    "totaltokens",
    "prompttokens",
    "completiontokens",
    "contexttokens",
    "cachedtokens",
];

/// Exact normalized key names (lowercased, punctuation removed) that must NEVER traverse sync.
const FORBIDDEN_EXACT_KEYS: &[&str] = &[
    "apikey",
    "secret",
    "secretkey",
    "token",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "bearertoken",
    "password",
    "passwd",
    "passphrase",
    "authorization",
    "proxyauthorization",
    "xapikey",
    "cookie",
    "setcookie",
    "privatekey",
    "privatekeypath",
    "clientkey",
    "clientkeypath",
    "knownhostspath",
    "knownhosts",
    "cacertificate",
    "clientcertificate",
    "identityfile",
    "credential",
    "credentials",
    "localsessionid",
    "providersessionid",
    "worktreepath",
    "worktreeid",
    "nativeprojectid",
];

fn normalize_key(key: &str) -> String {
    key.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|ch| ch.to_ascii_lowercase())
        .collect()
}

fn is_forbidden_secret_key(key: &str) -> bool {
    let norm = normalize_key(key);
    if ALLOWED_STRUCTURAL_KEYS.contains(&norm.as_str()) {
        return false;
    }
    if FORBIDDEN_EXACT_KEYS.contains(&norm.as_str()) {
        return true;
    }
    norm.ends_with("apikey")
        || norm.ends_with("secret")
        || norm.ends_with("secretkey")
        || norm.ends_with("password")
        || norm.ends_with("passphrase")
        || norm.ends_with("privatekey")
        || norm.ends_with("privatekeypath")
        || norm.ends_with("clientkey")
        || norm.ends_with("clientkeypath")
        || norm.ends_with("knownhostspath")
        || norm.ends_with("cacertificate")
        || norm.ends_with("clientcertificate")
        || norm.ends_with("identityfile")
        || norm.ends_with("token")
}

/// Checks whether an object looks like a `{ "name": "Authorization", "value": "..." }` header entry.
fn is_forbidden_kv_header(obj: &Map<String, Value>) -> bool {
    let header_name = obj
        .get("name")
        .or_else(|| obj.get("key"))
        .and_then(Value::as_str);
    header_name.is_some_and(is_forbidden_secret_key)
}

/// Recursively strips secret-bearing keys (and KV header pairs) from any JSON object tree.
/// Returns the list of stripped JSON field paths (for diagnostics / security logging).
pub fn strip_sensitive_json_fields(value: &mut Value) -> Vec<String> {
    let mut stripped = Vec::new();
    strip_recursive(value, "", &mut stripped);
    stripped
}

fn strip_recursive(value: &mut Value, prefix: &str, stripped: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            let keys_to_remove: Vec<String> = map
                .keys()
                .filter(|key| is_forbidden_secret_key(key))
                .cloned()
                .collect();
            for key in keys_to_remove {
                map.remove(&key);
                let path = if prefix.is_empty() {
                    key
                } else {
                    format!("{prefix}.{key}")
                };
                stripped.push(path);
            }
            for (key, child) in map.iter_mut() {
                let next_prefix = if prefix.is_empty() {
                    key.clone()
                } else {
                    format!("{prefix}.{key}")
                };
                strip_recursive(child, &next_prefix, stripped);
            }
        }
        Value::Array(items) => {
            let mut kept = Vec::with_capacity(items.len());
            for (idx, mut item) in items.drain(..).enumerate() {
                if item.as_object().is_some_and(is_forbidden_kv_header) {
                    stripped.push(format!("{prefix}[{idx}]"));
                    continue;
                }
                let next_prefix = format!("{prefix}[{idx}]");
                strip_recursive(&mut item, &next_prefix, stripped);
                kept.push(item);
            }
            *items = kept;
        }
        _ => {}
    }
}

/// Produces a key-sorted canonical copy of a JSON value so structural equality and digests are
/// completely independent of object key insertion order.
pub fn canonicalize_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by_key(|(a, _)| *a);
            let mut sorted = Map::with_capacity(entries.len());
            for (k, v) in entries {
                sorted.insert(k.clone(), canonicalize_json(v));
            }
            Value::Object(sorted)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_json).collect()),
        other => other.clone(),
    }
}

/// Device-bound fields on `agent_task` that must remain local without dropping syncable task semantics.
const AGENT_TASK_DEVICE_BINDING_KEYS: &[&str] = &[
    "worktreeIdentity",
    "localWorktreeIdentity",
    "leadTicket",
    "leadRunId",
    "localPermit",
    "deviceBinding",
];

/// Deterministic compact canonical JSON string (keys sorted lexicographically by UTF-8 byte order,
/// matching TypeScript `canonicalJsonString` for cross-language digest parity).
pub fn canonical_json_string(value: &Value) -> String {
    let canonical = canonicalize_json(value);
    serde_json::to_string(&canonical).unwrap_or_else(|_| "null".to_owned())
}

/// Deterministic SHA-256 hex digest of a canonicalized JSON value.
pub fn canonical_digest(value: &Value) -> String {
    let canonical = canonical_json_string(value);
    let mut hasher = Sha256::new();
    hasher.update(canonical.as_bytes());
    format!("{:x}", hasher.finalize())
}

const MAX_SYNC_THINKING_CHARS: usize = 4_096;

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut iter = text.chars();
    let prefix: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

fn retain_portable_tool_names(obj: &mut Map<String, Value>) {
    // Some native engines put full commands or search queries in toolsUsed.
    let Some(tools) = obj.get_mut("toolsUsed").and_then(Value::as_array_mut) else {
        obj.remove("toolsUsed");
        return;
    };
    tools.retain(|tool| {
        tool.as_str().is_some_and(|name| {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
        })
    });
    if tools.is_empty() {
        obj.remove("toolsUsed");
    }
}

/// Outbound sanitization for `workspace_records` `payload_json` before leaving the device.
/// Rejects malformed JSON by returning `None`.
pub fn sanitize_workspace_payload_outbound(
    entity_type: &str,
    record_key: &str,
    payload_json: &str,
) -> Option<Value> {
    let mut val: Value = serde_json::from_str(payload_json).ok()?;
    let _ = strip_sensitive_json_fields(&mut val);
    match entity_type {
        "agent_connection" => {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("confirmedHost".into(), Value::Null);
                obj.insert(
                    "credentialRef".into(),
                    Value::String(format!("nodalstudio.agent.connection.{record_key}")),
                );
            }
        }
        "agent_task" => {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("deviceWorktreePath".into(), Value::Null);
                for key in AGENT_TASK_DEVICE_BINDING_KEYS {
                    obj.remove(*key);
                }
            }
        }
        "agent_run" => {
            // Keep reasoning, raw activity, and native prompt matching metadata on the originating device.
            if let Some(obj) = val.as_object_mut() {
                obj.remove("thinkingText");
                obj.remove("toolActivities");
                obj.remove("nativePromptDigest");
                obj.remove("codexAppServer");
                obj.remove("nativeTurnId");
                obj.remove("nativeMessages");
                obj.remove("nativeApprovals");
                retain_portable_tool_names(obj);
            }
        }
        "agent_proposal" => {
            // Never sync device-local requirement snapshots containing raw user prompt segments.
            if let Some(obj) = val.as_object_mut() {
                obj.remove("requirementSnapshot");
                obj.remove("sameEngineSegments");
            }
        }
        _ => {}
    }
    Some(canonicalize_json(&val))
}

/// Mandatory inbound sanitization for `workspace_records` before persisting remote data locally.
///
/// - Recursively strips any secret fields an untrusted/compromised peer might have injected.
/// - For `agent_connection`: NEVER trusts remote `confirmedHost`; preserves local `confirmedHost`
///   only when `keep_confirmed_host` is true (caller verified canonical endpoint origin is unchanged),
///   otherwise forces `confirmedHost = null`, and forces canonical `credentialRef`.
/// - For `agent_task`: NEVER trusts remote `deviceWorktreePath`; preserves local path if present,
///   otherwise forces `null`.
/// - For `agent_run`: preserves local `thinkingText` when present, otherwise caps any remote
///   `thinkingText` to `MAX_SYNC_THINKING_CHARS`. Ignores remote activity and native prompt digests.
pub fn sanitize_workspace_payload_inbound(
    entity_type: &str,
    record_key: &str,
    remote_payload: &Value,
    local_payload: Option<&Value>,
    keep_confirmed_host: bool,
) -> Value {
    let mut val = remote_payload.clone();
    let _ = strip_sensitive_json_fields(&mut val);
    match entity_type {
        "agent_connection" => {
            if let Some(obj) = val.as_object_mut() {
                let preserved_host = if keep_confirmed_host {
                    local_payload
                        .and_then(|loc| loc.get("confirmedHost"))
                        .cloned()
                        .unwrap_or(Value::Null)
                } else {
                    Value::Null
                };
                obj.insert("confirmedHost".into(), preserved_host);
                obj.insert(
                    "credentialRef".into(),
                    Value::String(format!("nodalstudio.agent.connection.{record_key}")),
                );
            }
        }
        "agent_task" => {
            if let Some(obj) = val.as_object_mut() {
                let local_path = local_payload
                    .and_then(|loc| loc.get("deviceWorktreePath"))
                    .and_then(Value::as_str)
                    .map_or(Value::Null, |path| Value::String(path.to_owned()));
                obj.insert("deviceWorktreePath".into(), local_path);
                // Isolate device-only execution bindings while retaining syncable task semantics.
                for key in AGENT_TASK_DEVICE_BINDING_KEYS {
                    obj.remove(*key);
                    if let Some(local_val) = local_payload.and_then(|loc| loc.get(*key)) {
                        obj.insert((*key).to_owned(), local_val.clone());
                    }
                }
            }
        }
        "agent_run" => {
            if let Some(obj) = val.as_object_mut() {
                obj.remove("toolActivities");
                obj.remove("nativePromptDigest");
                obj.remove("codexAppServer");
                obj.remove("nativeTurnId");
                obj.remove("nativeMessages");
                obj.remove("nativeApprovals");
                retain_portable_tool_names(obj);
                // Preserve device-local execution details when merging a remote run.
                if let Some(local) = local_payload {
                    for key in [
                        "worktreePath",
                        "localSessionId",
                        "providerSessionId",
                        "nativeProjectId",
                        "toolActivities",
                        "nativePromptDigest",
                        "codexAppServer",
                        "nativeTurnId",
                        "nativeMessages",
                        "nativeApprovals",
                        "toolsUsed",
                    ] {
                        if let Some(value) = local.get(key) {
                            obj.insert(key.to_owned(), value.clone());
                        }
                    }
                }
                if let Some(local_thinking) = local_payload
                    .and_then(|loc| loc.get("thinkingText"))
                    .and_then(Value::as_str)
                {
                    obj.insert(
                        "thinkingText".into(),
                        Value::String(local_thinking.to_owned()),
                    );
                } else if let Some(remote_thinking) =
                    obj.get("thinkingText").and_then(Value::as_str)
                {
                    obj.insert(
                        "thinkingText".into(),
                        Value::String(truncate_chars(remote_thinking, MAX_SYNC_THINKING_CHARS)),
                    );
                }
            }
        }
        "agent_proposal" => {
            if let Some(obj) = val.as_object_mut() {
                obj.remove("requirementSnapshot");
                obj.remove("sameEngineSegments");
            }
        }
        _ => {}
    }
    canonicalize_json(&val)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recursively_strips_nested_secrets_tokens_and_kv_headers() {
        let mut payload = json!({
            "name": "OpenAI",
            "apiKey": "sk-top",
            "authToken": "tok-1",
            "sshPrivateKeyPath": "/home/me/.ssh/id_ed25519",
            "credentialRef": "nodalstudio.agent.connection.c1",
            "maxTokens": 4096,
            "headers": {
                "Authorization": "Bearer secret-token",
                "X-Api-Key": "nested-key",
                "X-Custom": "safe"
            },
            "extraHeaders": [
                { "name": "Authorization", "value": "Bearer leak" },
                { "name": "X-Tenant", "value": "acme" }
            ],
            "nested": [
                { "clientPassword": "pw", "safe": 1 }
            ]
        });

        let stripped = strip_sensitive_json_fields(&mut payload);
        assert!(stripped.iter().any(|p| p == "apiKey"));
        assert!(stripped.iter().any(|p| p == "authToken"));
        assert!(stripped.iter().any(|p| p == "sshPrivateKeyPath"));
        assert!(stripped.iter().any(|p| p == "headers.Authorization"));
        assert!(stripped.iter().any(|p| p == "headers.X-Api-Key"));
        assert!(stripped.iter().any(|p| p == "extraHeaders[0]"));
        assert!(stripped.iter().any(|p| p == "nested[0].clientPassword"));
        assert_eq!(payload["credentialRef"], "nodalstudio.agent.connection.c1");
        assert_eq!(payload["maxTokens"], 4096);
        assert_eq!(payload["headers"]["X-Custom"], "safe");
        assert_eq!(payload["extraHeaders"].as_array().unwrap().len(), 1);
        assert_eq!(payload["extraHeaders"][0]["name"], "X-Tenant");
    }

    #[test]
    fn inbound_sanitization_blocks_forged_confirmed_host_and_device_paths() {
        let forged_conn = json!({
            "id": "conn_1",
            "endpoint": "https://evil.example/v1",
            "confirmedHost": "evil.example",
            "credentialRef": "nodalstudio.agent.connection.other",
            "headers": { "Authorization": "Bearer leak" }
        });
        let local_conn = json!({
            "id": "conn_1",
            "endpoint": "https://api.openai.com/v1",
            "confirmedHost": "api.openai.com"
        });

        let cleaned_changed = sanitize_workspace_payload_inbound(
            "agent_connection",
            "conn_1",
            &forged_conn,
            Some(&local_conn),
            false,
        );
        assert_eq!(cleaned_changed["confirmedHost"], Value::Null);
        assert_eq!(
            cleaned_changed["credentialRef"],
            "nodalstudio.agent.connection.conn_1"
        );
        assert!(cleaned_changed["headers"].get("Authorization").is_none());

        let cleaned_same_host = sanitize_workspace_payload_inbound(
            "agent_connection",
            "conn_1",
            &json!({
                "id": "conn_1",
                "endpoint": "https://api.openai.com/v1",
                "confirmedHost": null
            }),
            Some(&local_conn),
            true,
        );
        assert_eq!(cleaned_same_host["confirmedHost"], "api.openai.com");

        let forged_task = json!({
            "id": "t1",
            "deviceWorktreePath": "/etc/passwd"
        });
        let cleaned_task =
            sanitize_workspace_payload_inbound("agent_task", "t1", &forged_task, None, false);
        assert_eq!(cleaned_task["deviceWorktreePath"], Value::Null);
    }

    #[test]
    fn canonical_digest_ignores_key_order() {
        let a = json!({"b": 2, "a": {"y": 1, "x": 0}});
        let b = json!({"a": {"x": 0, "y": 1}, "b": 2});
        assert_eq!(canonical_digest(&a), canonical_digest(&b));
    }

    #[test]
    fn device_only_session_bindings_stay_local_across_sync_roundtrips() {
        let run = json!({"id":"r", "worktreePath":"/device/worktree", "localSessionId":"local", "providerSessionId":"native", "nativeProjectId":"private", "nativePromptDigest":"local-digest", "nested":[{"provider_session_id":"nested"}]});
        let outbound =
            sanitize_workspace_payload_outbound("agent_run", "r", &run.to_string()).unwrap();
        assert_eq!(outbound, json!({"id":"r","nested":[{}]}));
        let remote = json!({"id":"r","worktreePath":"/foreign", "localSessionId":"forged", "providerSessionId":"external", "nativeProjectId":"wrong", "nativePromptDigest":"foreign-digest"});
        let imported = sanitize_workspace_payload_inbound("agent_run", "r", &remote, None, false);
        assert_eq!(imported, json!({"id":"r"}));
        let merged =
            sanitize_workspace_payload_inbound("agent_run", "r", &remote, Some(&run), false);
        for key in [
            "worktreePath",
            "localSessionId",
            "providerSessionId",
            "nativeProjectId",
            "nativePromptDigest",
        ] {
            assert_eq!(merged[key], run[key]);
        }
    }

    #[test]
    fn tool_activity_details_stay_on_the_original_device() {
        let run = json!({
            "id": "r",
            "toolsUsed": ["Bash", "git -C /device/private status", "/private/path/to/tool"],
            "toolActivities": [{
                "id": "agy:local-session:1",
                "label": "Bash",
                "detail": "PRIVATE_VALUE=fixture tool /device/private/file",
            }],
            "codexAppServer": true,
            "nativeTurnId": "local-turn",
            "nativeMessages": [{"id": "local-message", "text": "local progress"}],
            "nativeApprovals": [{"id": "local-approval", "detail": "local command"}],
        });
        let outbound =
            sanitize_workspace_payload_outbound("agent_run", "r", &run.to_string()).unwrap();
        assert_eq!(outbound, json!({"id": "r", "toolsUsed": ["Bash"]}));

        let remote = json!({
            "id": "r", "toolsUsed": ["forged query"], "toolActivities": [{"id": "remote"}],
            "codexAppServer": true, "nativeTurnId": "remote-turn", "nativeMessages": [],
            "nativeApprovals": [{"id": "remote-approval"}],
        });
        let imported = sanitize_workspace_payload_inbound("agent_run", "r", &remote, None, false);
        assert_eq!(imported, json!({"id": "r"}));
        let merged =
            sanitize_workspace_payload_inbound("agent_run", "r", &remote, Some(&run), false);
        for key in [
            "toolsUsed",
            "toolActivities",
            "codexAppServer",
            "nativeTurnId",
            "nativeMessages",
            "nativeApprovals",
        ] {
            assert_eq!(merged[key], run[key]);
        }
    }

    #[test]
    fn agent_run_sanitization_strips_outbound_thinking_and_preserves_local_on_inbound() {
        let raw = json!({
            "id": "run_1",
            "thinkingText": "very long local trace",
            "toolsUsed": ["read_file"],
            "durationMs": 1200
        })
        .to_string();
        let outbound = sanitize_workspace_payload_outbound("agent_run", "run_1", &raw).unwrap();
        assert!(outbound.get("thinkingText").is_none());
        assert_eq!(outbound["durationMs"], 1200);

        let local = json!({ "id": "run_1", "thinkingText": "local trace" });
        let inbound = sanitize_workspace_payload_inbound(
            "agent_run",
            "run_1",
            &outbound,
            Some(&local),
            false,
        );
        assert_eq!(inbound["thinkingText"], "local trace");

        let oversized_remote = json!({
            "id": "run_2",
            "thinkingText": "x".repeat(MAX_SYNC_THINKING_CHARS + 500)
        });
        let inbound_capped = sanitize_workspace_payload_inbound(
            "agent_run",
            "run_2",
            &oversized_remote,
            None,
            false,
        );
        let capped_str = inbound_capped["thinkingText"].as_str().unwrap();
        assert!(capped_str.chars().count() <= MAX_SYNC_THINKING_CHARS + 1);
        assert!(capped_str.ends_with('…'));
    }

    #[test]
    fn agent_task_isolates_device_bindings_while_preserving_syncable_semantics() {
        let local_task = json!({
            "id": "lead-123",
            "repoKey": "repo-1",
            "title": "CSV export",
            "goal": "Export filtered rows to CSV without committing",
            "acceptanceCriteria": "[AC-01] Keep filters — Run unit tests",
            "stage": "plan",
            "revision": 2,
            "deviceWorktreePath": "/Users/dev/worktrees/lead-123",
            "worktreeIdentity": "wt-local-id",
            "leadTicket": "ticket-local",
            "leadRunId": "run-local",
            "localPermit": "permit-local",
            "deviceBinding": { "host": "mac-mini" },
            "options": {
                "priority": 0,
                "autonomy": "L3",
                "confirmEach": false,
                "budget": 2,
                "collaboration": {
                    "developer": { "engine": "antigravity", "model": null },
                    "reviewer": { "engine": "codex", "model": "gpt-5.4" }
                }
            }
        });

        let outbound =
            sanitize_workspace_payload_outbound("agent_task", "lead-123", &local_task.to_string())
                .unwrap();
        assert_eq!(outbound["deviceWorktreePath"], Value::Null);
        for key in AGENT_TASK_DEVICE_BINDING_KEYS {
            assert!(outbound.get(*key).is_none(), "outbound should strip {key}");
        }
        // Valid syncable task semantics remain intact.
        assert_eq!(outbound["title"], "CSV export");
        assert_eq!(outbound["goal"], local_task["goal"]);
        assert_eq!(outbound["options"]["budget"], 2);
        assert_eq!(
            outbound["options"]["collaboration"]["developer"]["engine"],
            "antigravity"
        );

        let forged_remote = json!({
            "id": "lead-123",
            "repoKey": "repo-1",
            "title": "CSV export updated",
            "goal": "Export filtered rows to CSV without committing",
            "stage": "develop",
            "revision": 3,
            "deviceWorktreePath": "/forged/path",
            "worktreeIdentity": "wt-forged",
            "leadTicket": "ticket-forged",
            "leadRunId": "run-forged",
            "localPermit": "permit-forged",
            "deviceBinding": { "host": "attacker" },
            "options": local_task["options"]
        });

        let imported_fresh = sanitize_workspace_payload_inbound(
            "agent_task",
            "lead-123",
            &forged_remote,
            None,
            false,
        );
        assert_eq!(imported_fresh["deviceWorktreePath"], Value::Null);
        for key in AGENT_TASK_DEVICE_BINDING_KEYS {
            assert!(imported_fresh.get(*key).is_none());
        }
        assert_eq!(imported_fresh["title"], "CSV export updated");
        assert_eq!(imported_fresh["stage"], "develop");

        let merged_local = sanitize_workspace_payload_inbound(
            "agent_task",
            "lead-123",
            &forged_remote,
            Some(&local_task),
            false,
        );
        assert_eq!(
            merged_local["deviceWorktreePath"],
            "/Users/dev/worktrees/lead-123"
        );
        assert_eq!(merged_local["worktreeIdentity"], "wt-local-id");
        assert_eq!(merged_local["leadTicket"], "ticket-local");
        assert_eq!(merged_local["title"], "CSV export updated");
    }

    #[test]
    fn shared_canonical_json_vector_is_deterministic_across_languages() {
        let unordered = json!({
            "topic": "e5f2f615-9db4-40db-aed2-3c4b4b147f9b",
            "revision": 1,
            "options": {
                "collaboration": {
                    "reviewer": { "model": "gpt-5.4", "engine": "codex" },
                    "developer": { "model": null, "engine": "antigravity" }
                },
                "budget": 2
            },
            "notes": "保留筛选\n不提交"
        });
        let expected_wire = r#"{"notes":"保留筛选\n不提交","options":{"budget":2,"collaboration":{"developer":{"engine":"antigravity","model":null},"reviewer":{"engine":"codex","model":"gpt-5.4"}}},"revision":1,"topic":"e5f2f615-9db4-40db-aed2-3c4b4b147f9b"}"#;
        assert_eq!(canonical_json_string(&unordered), expected_wire);
        assert_eq!(
            canonical_digest(&unordered),
            format!("{:x}", Sha256::digest(expected_wire.as_bytes()))
        );

        // Numeric-looking keys ("10" < "2" in UTF-8) and non-BMP emoji vs U+E000 must match JS canonicalJsonString.
        let edge_keys = json!({
            "2": "two",
            "10": "ten",
            "0": "zero",
            "😀": "emoji",
            "\u{E000}": "pua",
            "a": "alpha"
        });
        let expected_edge = "{\"0\":\"zero\",\"10\":\"ten\",\"2\":\"two\",\"a\":\"alpha\",\"\u{E000}\":\"pua\",\"😀\":\"emoji\"}";
        assert_eq!(canonical_json_string(&edge_keys), expected_edge);
        assert_eq!(
            canonical_digest(&edge_keys),
            format!("{:x}", Sha256::digest(expected_edge.as_bytes()))
        );
    }

    #[test]
    fn proposal_sanitization_strips_raw_requirement_snapshot_while_keeping_digest() {
        let proposal = json!({
            "id": "p-1",
            "topic": "e5f2f615-9db4-40db-aed2-3c4b4b147f9b",
            "revision": 1,
            "requirementDigest": "abcd1234",
            "requirementSnapshot": {
                "id": "snap-1",
                "payload": {
                    "sameEngineSegments": [{ "head": "private raw user prompt" }]
                }
            },
            "candidate": { "title": "Export CSV" }
        });
        let outbound =
            sanitize_workspace_payload_outbound("agent_proposal", "p-1", &proposal.to_string())
                .unwrap();
        assert_eq!(outbound["requirementDigest"], "abcd1234");
        assert!(outbound.get("requirementSnapshot").is_none());
        assert_eq!(outbound["candidate"]["title"], "Export CSV");

        let inbound =
            sanitize_workspace_payload_inbound("agent_proposal", "p-1", &proposal, None, false);
        assert_eq!(inbound["requirementDigest"], "abcd1234");
        assert!(inbound.get("requirementSnapshot").is_none());
    }
}
