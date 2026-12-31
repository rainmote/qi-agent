use qi_agent_tui::{
    HistoryItem, ToolStatus, UiProjection,
    projection::{apply_envelope, from_snapshot},
};
use serde_json::{Value, json};

fn send(p: UiProjection, run: &str, event: &str, data: Value) -> UiProjection {
    let frame = json!({"type":"event", "run_id":run, "event":event, "data":data});
    apply_envelope(p, &serde_json::from_value(frame).unwrap())
}

fn statuses(p: &UiProjection) -> Vec<ToolStatus> {
    p.history
        .iter()
        .filter_map(|item| match item {
            HistoryItem::ToolGroup { tools, .. } => Some(tools.iter().map(|t| t.status)),
            _ => None,
        })
        .flatten()
        .collect()
}

#[test]
fn worker_run_id_does_not_hide_the_current_step_result() {
    // The live worker includes run_id on the frame without an explicit batch-key.
    let mut p = UiProjection::default();
    for (kind, data) in [
        ("agent/state", json!({"phase":"model"})),
        ("step/start", json!({"step":1})),
        (
            "tool/call",
            json!({"call-id":"r","name":"read","arguments":{"path":"README.md"}}),
        ),
        ("tool.execution/start", json!({"call-id":"r","name":"read"})),
        (
            "tool/result",
            json!({"call-id":"r","name":"read","ok":true,"content":"hello"}),
        ),
        ("step/end", json!({"step":1})),
        ("agent/state", json!({"phase":"idle"})),
    ] {
        p = send(p, "run1", kind, data);
    }
    assert_eq!(statuses(&p), [ToolStatus::Success]);
}

#[test]
fn replay_keeps_reused_call_ids_in_their_own_steps() {
    let mut rows = Vec::new();
    for step in 1..=2 {
        for (kind, data) in [
            ("step/start", json!({"step":step})),
            ("tool/call", json!({"call-id":"r","name":"read"})),
            ("tool/result", json!({"call-id":"r","ok":step==2})),
            ("step/end", json!({"step":step})),
        ] {
            rows.push(json!({"type":kind,"seq":rows.len()+1,"run_id":"run1","data":data}));
        }
    }
    let p = from_snapshot(
        serde_json::from_value(json!({"events":rows,"state":{"phase":"idle"}})).unwrap(),
    );
    assert_eq!(statuses(&p), [ToolStatus::Error, ToolStatus::Success]);
}

#[test]
fn explicit_batch_wins_and_incomplete_calls_are_still_canceled() {
    let mut p = send(
        UiProjection::default(),
        "run1",
        "agent/state",
        json!({"phase":"running"}),
    );
    for step in ["a", "b"] {
        p = send(p, "run1", "step/start", json!({"batch-key":step}));
        p = send(p, "run1", "tool/call", json!({"call-id":"r","name":"read"}));
    }
    p = send(
        p,
        "run1",
        "tool/result",
        json!({"batch-key":"a","call-id":"r","ok":true}),
    );
    p = send(p, "run1", "agent/state", json!({"phase":"idle"}));
    assert_eq!(statuses(&p), [ToolStatus::Success, ToolStatus::Canceled]);
}

#[test]
fn late_result_does_not_complete_another_runs_call() {
    let mut p = UiProjection::default();
    p = send(p, "old", "tool/call", json!({"call-id":"r","name":"read"}));
    p = send(p, "new", "step/start", json!({"step":1}));
    p = send(p, "new", "tool/call", json!({"call-id":"r","name":"read"}));
    p = send(p, "old", "tool/result", json!({"call-id":"r","ok":true}));
    assert_eq!(statuses(&p), [ToolStatus::Success, ToolStatus::Pending]);
}
