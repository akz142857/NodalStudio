//! Only send display fields over the project board IPC. The local record is unchanged.
use super::delivery::tail;
use serde_json::{Value, json};

fn source(value: &Value) -> Option<Value> {
    Some(json!({
        "stepId":value["stepId"].as_str()?,
        "brief":value["brief"].as_str().filter(|s| matches!(*s, "handoff" | "rework")),
        "engine":value["engine"].as_str()?,
        "planVersion":value["planVersion"].as_i64()?,
        "attempt":value["attempt"].as_i64()?,
        "runId":value["runId"].as_str()?,
    }))
}

fn db_graph(value: &Value) -> Option<Value> {
    let graph = value.as_object()?;
    let tools: Vec<Value> = graph
        .get("tools")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(16)
        .filter_map(|tool| {
            let name = tool
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| snapshot_store::external_mcp::is_known_graph_mcp_tool(name))?;
            let calls = tool
                .get("calls")
                .and_then(Value::as_u64)
                .filter(|&calls| calls > 0)?;
            Some(json!({
                "name": name,
                "calls": calls,
            }))
        })
        .collect();
    if tools.is_empty() {
        return None;
    }
    let table_count = graph.get("tableCount").and_then(Value::as_u64).unwrap_or(0);
    Some(json!({
        "tools": tools,
        "tableCount": table_count,
    }))
}

pub(super) fn for_board(raw: &str) -> Option<String> {
    let data: Value = serde_json::from_str(raw).ok()?;
    let fields = data.as_object()?;
    let mut display = json!({});
    if let Some(check) = data["verification"].as_object() {
        for key in [
            "classification",
            "failed",
            "count",
            "baselineFailed",
            "progress",
            "covered",
            "coveredIds",
            "rejectedIds",
            "adapter",
            "evidenceId",
            "artifactIds",
            "invalidReferences",
            "methodMismatches",
        ] {
            if let Some(value) = check.get(key) {
                display["verification"][key] = value.clone();
            }
        }
    }
    for key in [
        "artifactId",
        "headCommit",
        "afterFingerprint",
        "executionStatus",
        "providerFailure",
    ] {
        if let Some(value) = fields.get(key).and_then(Value::as_str) {
            display[key] = json!(value);
        }
    }
    if let Some(verdict @ ("APPROVE" | "REQUEST_CHANGES" | "FAIL" | "PASS")) =
        data["specialistVerdict"].as_str()
    {
        display["specialistVerdict"] = json!(verdict);
    }
    for key in ["error", "recoveryReason"] {
        if let Some(value) = fields.get(key).and_then(Value::as_str) {
            display[key] = json!(tail(value));
        }
    }
    if let Some(code) = data["exitCode"].as_i64() {
        display["exitCode"] = json!(code);
    }
    if data["providerSessionId"]
        .as_str()
        .is_some_and(|id| !id.is_empty())
        && data["contractViolation"] != true
    {
        display["hasConversation"] = json!(true);
    }
    if let Some(usage) = data["usage"].as_object()
        && let Some(tokens) = usage.get("totalTokens")
    {
        // Do not round u64 totals in a JavaScript Number.
        display["usage"] = json!({"totalTokens":match tokens {
            Value::Null => Value::Null,
            n => json!(n.as_u64().map(|v| v.to_string()).unwrap_or_default()),
        }});
    }
    if let Some(tools) = data["toolOutcomes"].as_array() {
        display["toolOutcomes"] = tools
            .iter()
            .filter_map(|tool| {
                Some(json!({
                    "category":tool["category"].as_str()?,
                    "phase":tool["phase"].as_str()?,
                    "exitCode":tool["exitCode"].as_i64(),
                }))
            })
            .collect();
    }
    if let Some(context) = data["context"].as_object() {
        let sources: Vec<_> = context
            .get("sources")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .take(6)
            .filter_map(source)
            .collect();
        let mut projected_context = json!({
            "resumed": context.get("resumed").and_then(source),
            "sources": sources,
        });
        if let Some(graph) = context.get("dbGraph").and_then(db_graph) {
            projected_context["dbGraph"] = graph;
        }
        display["context"] = projected_context;
    }
    Some(display.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_display_evidence_without_native_identifiers_or_nested_payloads() {
        let prior = json!({"engine":"codex","stepId":"test","attempt":1,"planVersion":3,
            "runId":"run","private":"hidden"});
        let result = json!({
            "verification":{"classification":"existing","report":{"cases":["hidden"]},"command":"hidden","failed":1},
            "specialistVerdict":"REQUEST_CHANGES","providerSessionId":"hidden", "error":"API_KEY=hidden",
            "usage":{"totalTokens":u64::MAX,"extra":"hidden"},
            "context":{"resumed":prior,"sources":[prior]}, "private":"hidden",
            "toolOutcomes":[{"category":"read","phase":"done","command":"hidden"}],
        });
        let wire = for_board(&result.to_string()).unwrap();
        assert!(!wire.contains("hidden"));
        let display: Value = serde_json::from_str(&wire).unwrap();
        assert_eq!(display["usage"]["totalTokens"], u64::MAX.to_string());
        assert_eq!(display["context"]["resumed"]["runId"], "run");
        assert_eq!(display["hasConversation"], true);
        assert_eq!(display["specialistVerdict"], "REQUEST_CHANGES");
        assert_eq!(
            display["verification"],
            json!({"classification":"existing","failed":1})
        );
        assert!(for_board("invalid").is_none());
    }

    #[test]
    fn preserves_sanitized_db_graph_and_strips_extra_or_invalid_fields() {
        let prior = json!({"engine":"codex","stepId":"review","attempt":1,"planVersion":2,
            "runId":"run-1","private":"hidden"});
        let result = json!({
            "context": {
                "resumed": prior,
                "sources": [prior],
                "dbGraph": {
                    "tools": [
                        { "name": "nodal_db_find_tables", "calls": 1, "args": { "query": "private.secrets" } },
                        { "name": "nodal_db_inspect_table", "calls": 2, "tableKey": "private.users" },
                        { "name": "nodal_db_find_relationships", "calls": 1 },
                        { "name": "nodal_db_table_code_refs", "calls": 2, "args": { "table": "private.secrets" }, "path": "/Users/alice/secret" },
                        { "name": "nodal_db_schema_diff_impact", "calls": 1 },
                        { "name": "nodal_db_context_hints", "calls": 1 },
                        { "name": "nodal_code_callers", "calls": 3, "symbol": "secret_fn", "path": "/Users/alice/repo/src/lib.rs" },
                        { "name": "nodal_code_blast_radius", "calls": 2, "extra": "secret-blast" },
                        { "name": "nodal_context_census", "calls": 1, "root": "/Users/alice/workspace" },
                        { "name": "nodal_db_arbitrary", "calls": 4 },
                        { "name": "nodal_code_evil", "calls": 2 },
                        { "name": "nodal_context_dump", "calls": 1 },
                        { "name": "nodal_plan_upsert", "calls": 3 },
                        { "name": "nodal_db_find_tables", "calls": 0 },
                        { "name": "nodal_db_/etc/passwd", "calls": 1 },
                        { "name": "nodal_db_", "calls": 1 }
                    ],
                    "tableCount": 4,
                    "projectPath": "/Users/alice/workspace",
                    "rawMetadata": "secret-metadata"
                }
            }
        });
        let wire = for_board(&result.to_string()).unwrap();
        for forbidden in [
            "hidden",
            "private.secrets",
            "private.users",
            "secret_fn",
            "secret-blast",
            "/Users/alice",
            "secret-metadata",
            "nodal_db_arbitrary",
            "nodal_code_evil",
            "nodal_context_dump",
            "nodal_plan_upsert",
            "/etc/passwd",
        ] {
            assert!(!wire.contains(forbidden), "unexpected leak: {forbidden}");
        }

        let display: Value = serde_json::from_str(&wire).unwrap();
        assert_eq!(display["context"]["resumed"]["runId"], "run-1");
        assert_eq!(
            display["context"]["dbGraph"],
            json!({
                "tools": [
                    { "name": "nodal_db_find_tables", "calls": 1 },
                    { "name": "nodal_db_inspect_table", "calls": 2 },
                    { "name": "nodal_db_find_relationships", "calls": 1 },
                    { "name": "nodal_db_table_code_refs", "calls": 2 },
                    { "name": "nodal_db_schema_diff_impact", "calls": 1 },
                    { "name": "nodal_db_context_hints", "calls": 1 },
                    { "name": "nodal_code_callers", "calls": 3 },
                    { "name": "nodal_code_blast_radius", "calls": 2 },
                    { "name": "nodal_context_census", "calls": 1 }
                ],
                "tableCount": 4
            })
        );
    }

    #[test]
    fn omits_db_graph_when_only_disallowed_or_zero_call_tools_remain() {
        let invalid_only = json!({
            "context": {
                "resumed": null,
                "sources": [],
                "dbGraph": {
                    "tools": [
                        { "name": "other_tool", "calls": 2 },
                        { "name": "nodal_db_arbitrary", "calls": 2 },
                        { "name": "nodal_code_evil", "calls": 2 },
                        { "name": "nodal_context_dump", "calls": 2 },
                        { "name": "nodal_plan_upsert", "calls": 2 },
                        { "name": "nodal_db_find_tables", "calls": 0 },
                        { "name": "nodal_code_callers", "calls": 0 },
                        { "name": "nodal_context_census", "calls": 0 }
                    ],
                    "tableCount": 3,
                    "secret": "hidden"
                }
            }
        });
        let invalid_wire = for_board(&invalid_only.to_string()).unwrap();
        assert!(!invalid_wire.contains("hidden"));
        let invalid_display: Value = serde_json::from_str(&invalid_wire).unwrap();
        assert!(invalid_display["context"].get("dbGraph").is_none());
    }
}
