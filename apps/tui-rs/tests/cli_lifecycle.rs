//! Exercise the real command path up to the controlling terminal boundary.
use qi_agent_tui::wire;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{BufRead, BufReader, Write},
    os::unix::net::UnixListener,
    path::PathBuf,
    process::{Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

struct Sandbox(PathBuf);

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// A real socket lets us count requests, lose replies and reject mutations
// deterministically, without a terminal, external providers or a user daemon.
fn cli(args: &[&str], mut reply: impl FnMut(&Value) -> Option<Value>) -> (Output, Vec<Value>) {
    let root = Sandbox(PathBuf::from("/tmp").join(format!("qi-cli-{}", Uuid::new_v4())));
    fs::create_dir(&root.0).unwrap();
    let listener = UnixListener::bind(root.0.join("daemon.sock")).unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_qi-agent"))
        .args(args)
        .env_clear()
        .env("QI_AGENT_RUNTIME_DIR", &root.0)
        .env("QI_AGENT_STATE_DIR", root.0.join("state"))
        .env("QI_AGENT_HOME", root.0.join("home"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut requests = Vec::new();
    while child.try_wait().unwrap().is_none() {
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("CLI timed out with {requests:?}");
        }
        let (mut socket, _) = match listener.accept() {
            Ok(pair) => pair,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            Err(error) => panic!("{error}"),
        };
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        for line in BufReader::new(socket.try_clone().unwrap()).lines() {
            let request: Value = serde_json::from_str(&line.unwrap()).unwrap();
            let id = request["request_id"].as_str().unwrap();
            let response = match request["method"].as_str().unwrap() {
                "daemon.hello" => Some(wire::response(
                    id,
                    json!({
                        "capabilities":["agent.preset-selection.v1", "repl.backend-selection.v1"]
                    }),
                )),
                _ => reply(&request),
            };
            requests.push(request);
            let Some(response) = response else { break };
            writeln!(socket, "{response}").unwrap();
        }
    }
    (child.wait_with_output().unwrap(), requests)
}

fn methods(requests: &[Value]) -> Vec<&str> {
    requests
        .iter()
        .map(|r| r["method"].as_str().unwrap())
        .collect()
}

fn fail_attach(request: &Value) -> Option<Value> {
    let id = request["request_id"].as_str().unwrap();
    Some(match request["method"].as_str().unwrap() {
        "agent.list" => wire::response(id, json!([])),
        "agent.create" => wire::response(id, json!({"agent":{"agent_id":"agent-recover"}})),
        _ => wire::error_response(id, "injected snapshot failure", Value::Null),
    })
}

#[test]
fn new_skips_discovery_and_keeps_the_id_on_attach_failure() {
    let (out, requests) = cli(
        &[
            "new",
            "--preset",
            "standard",
            "--repl-backend",
            "jvm-clojure",
        ],
        fail_attach,
    );
    assert!(!out.status.success());
    assert_eq!(
        methods(&requests),
        ["daemon.hello", "agent.create", "agent.attach"]
    );
    let params = &requests[1]["params"];
    assert_eq!(params["include_snapshot"], false);
    assert_eq!(params["preset_id"], "standard");
    assert_eq!(params["repl_backend"], "jvm-clojure");
    assert_eq!(requests[2]["agent_id"], "agent-recover");
    let error = String::from_utf8(out.stderr).unwrap();
    assert!(
        error.contains("agent-recover") && error.contains("injected snapshot failure"),
        "{error}"
    );
}

#[test]
fn lost_attach_reply_never_creates_a_replacement() {
    let (out, requests) = cli(&["new", "--preset", "standard"], |r| {
        if r["method"] == "agent.attach" {
            None
        } else {
            fail_attach(r)
        }
    });
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("agent-recover"));
    assert_eq!(
        methods(&requests),
        ["daemon.hello", "agent.create", "agent.attach"]
    );
}

#[test]
fn implicit_creation_does_not_redirect_a_prompt_after_attach_failure() {
    let (out, requests) = cli(&["run", "--detach", "hello"], fail_attach);
    assert!(!out.status.success());
    assert_eq!(
        methods(&requests),
        ["daemon.hello", "agent.list", "agent.create", "agent.attach"]
    );
    assert_eq!(requests[2]["params"]["include_snapshot"], false);
}

#[test]
fn failed_reuse_keeps_the_original_target_and_does_not_submit() {
    let workspace = env::current_dir().unwrap().canonicalize().unwrap();
    let (out, requests) = cli(&["run", "--detach", "hello"], |r| {
        if r["method"] == "agent.list" {
            Some(wire::response(
                r["request_id"].as_str().unwrap(),
                json!([{
                    "workspace_path":workspace, "agent_id":"agent-existing", "status":"inactive"
                }]),
            ))
        } else {
            fail_attach(r)
        }
    });
    assert!(!out.status.success());
    assert_eq!(
        methods(&requests),
        ["daemon.hello", "agent.list", "agent.attach"]
    );
    assert_eq!(requests[2]["agent_id"], "agent-existing");
    assert!(String::from_utf8_lossy(&out.stderr).contains("agent-existing"));
}

#[test]
fn incomplete_attach_response_reports_the_recoverable_agent() {
    let (out, requests) = cli(&["new", "--preset", "standard"], |r| {
        if r["method"] == "agent.attach" {
            Some(wire::response(
                r["request_id"].as_str().unwrap(),
                json!({"snapshot": null}),
            ))
        } else {
            fail_attach(r)
        }
    });
    let error = String::from_utf8(out.stderr).unwrap();
    assert!(!out.status.success());
    assert!(
        error.contains("agent-recover") && error.contains("snapshot"),
        "{error}"
    );
    assert_eq!(
        methods(&requests),
        ["daemon.hello", "agent.create", "agent.attach"]
    );
}

#[test]
fn stop_checks_the_config_before_mutating() {
    let (out, requests) = cli(
        &["stop", "agent-root", "--config", "Cargo.toml"],
        fail_attach,
    );
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("different --config"));
    assert_eq!(methods(&requests), ["daemon.hello"]);
}

#[test]
fn stop_is_a_single_targeted_mutation_even_if_refused_or_uncertain() {
    for result in [
        "stopped",
        "observer",
        "uncertain",
        "disconnected",
        "subagent_attach_required",
    ] {
        let (out, requests) = cli(&["stop", "agent-root"], |r| {
            let id = r["request_id"].as_str().unwrap();
            match result {
                "stopped" => Some(wire::response(id, json!({"stopped":true}))),
                "disconnected" => None,
                "uncertain" => Some(wire::error_response(
                    id,
                    result,
                    json!({
                        "type":"subagent_attach_required", "status":"uncertain"
                    }),
                )),
                // An error message matching the code must never trigger a retry.
                "subagent_attach_required" => {
                    Some(wire::error_response(id, result, json!({"type":"observer"})))
                }
                _ => Some(wire::error_response(id, result, json!({"status":result}))),
            }
        });
        assert_eq!(methods(&requests), ["daemon.hello", "agent.stop"]);
        assert_eq!(requests[1]["agent_id"], "agent-root");
        assert_eq!(requests[1]["params"], json!({"claim_if_free":true}));
        assert!(
            requests[1]["command_id"]
                .as_str()
                .is_some_and(|id| !id.is_empty())
        );
        assert_eq!(out.status.success(), result == "stopped");
        if result == "stopped" {
            assert_eq!(
                serde_json::from_slice::<Value>(&out.stdout).unwrap()["stopped"],
                true
            );
        } else {
            assert!(String::from_utf8_lossy(&out.stderr).contains(result));
        }
    }
}

#[test]
fn only_a_typed_child_rejection_allows_attach_then_a_fresh_ordinary_stop() {
    for outcome in ["controller", "observer", "attach-failed", "stop-failed"] {
        let mut step = 0;
        let (out, requests) = cli(&["stop", "agent-child"], |r| {
            let id = r["request_id"].as_str().unwrap();
            step += 1;
            Some(match step {
                1 => wire::error_response(
                    id,
                    "attach first",
                    json!({"type":"subagent_attach_required"}),
                ),
                2 if outcome == "attach-failed" => {
                    wire::error_response(id, "unavailable", Value::Null)
                }
                2 => wire::response(
                    id,
                    json!({
                        "controller":outcome != "observer",
                        "agent":{"agent_id":"agent-child","is_child":true},
                        "snapshot":{}
                    }),
                ),
                3 if outcome == "stop-failed" => wire::error_response(
                    id,
                    "still rejected",
                    json!({"type":"subagent_attach_required"}),
                ),
                3 => wire::response(id, json!({"stopped":true})),
                _ => panic!("unexpected retry {r}"),
            })
        });
        assert_eq!(out.status.success(), outcome == "controller");
        assert_eq!(requests[1]["params"], json!({"claim_if_free":true}));
        for r in &requests[1..] {
            assert_eq!(r["agent_id"], "agent-child");
            assert_eq!(r["client_id"], requests[0]["client_id"]);
        }
        if matches!(outcome, "observer" | "attach-failed") {
            assert_eq!(
                methods(&requests),
                ["daemon.hello", "agent.stop", "agent.attach"]
            );
        } else {
            assert_eq!(
                methods(&requests),
                ["daemon.hello", "agent.stop", "agent.attach", "agent.stop"]
            );
            assert_eq!(requests[3]["params"], json!({}));
            assert!(requests[3]["command_id"].is_string());
            assert_ne!(requests[1]["command_id"], requests[3]["command_id"]);
        }
    }
}
