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
        display["context"] = json!({
            "resumed":context.get("resumed").and_then(source), "sources":sources,
        });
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
}
