//! Opt-in local timings. Only a process-local sequence, engine and fixed labels;
//! never record request identifiers, paths, arguments, prompts or model output.
use std::{
    cell::Cell,
    sync::{
        OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

tokio::task_local! { static SPAN: Span; }
static NEXT: AtomicU64 = AtomicU64::new(1);
static ENABLED: OnceLock<bool> = OnceLock::new();

pub(crate) struct Span {
    seq: u64,
    start: Instant,
    text: Cell<bool>,
    tool: Cell<bool>,
}
impl Span {
    fn log(&self, stage: &'static str) {
        eprintln!(
            "AGENT_TIME {} {} {}",
            self.seq,
            stage,
            self.start.elapsed().as_micros()
        );
    }
}
impl Drop for Span {
    fn drop(&mut self) {
        self.log("finish");
    }
}

pub(crate) async fn trace<T>(engine: &str, kind: &'static str, run: impl Future<Output = T>) -> T {
    if !*ENABLED.get_or_init(|| std::env::var_os("NODAL_AGENT_TIMINGS").is_some_and(|v| v == "1")) {
        return run.await;
    }
    let span = Span {
        seq: NEXT.fetch_add(1, Ordering::Relaxed),
        start: Instant::now(),
        text: Cell::new(false),
        tool: Cell::new(false),
    };
    eprintln!("AGENT_TIME {} {engine} {kind}", span.seq);
    SPAN.scope(span, run).await
}

pub(crate) fn mark(stage: &'static str) {
    let _ = SPAN.try_with(|span| span.log(stage));
}

pub(super) fn observe(event: &super::AgentCliEventPayload) {
    let _ = SPAN.try_with(|span| match event.kind.as_str() {
        "delta"
            if event.text.as_deref().is_some_and(|s| !s.trim().is_empty())
                && !span.text.replace(true) =>
        {
            span.log("first_text");
        }
        "tool" if !span.tool.replace(true) => span.log("first_tool"),
        _ => {}
    });
}
