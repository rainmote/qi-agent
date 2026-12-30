#![cfg(unix)]

use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, BufWriter, Write},
    os::unix::{fs::PermissionsExt, net::UnixStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Mutex, MutexGuard},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

const PROCESS_TIMEOUT: Duration = Duration::from_secs(30);
const CLIENT_TIMEOUT: Duration = Duration::from_secs(60);
static FAULT_TEST_LOCK: Mutex<()> = Mutex::new(());

fn daemon_binary() -> PathBuf {
    let compiled = PathBuf::from(env!("CARGO_BIN_EXE_dao"));
    if compiled.is_file() {
        return compiled;
    }

    // Cargo fingerprints can survive a repository move and leave the
    // compile-time CARGO_BIN_EXE path pointing at the old checkout. Prefer
    // the binary next to the currently running integration test in that case.
    // This also respects a caller-provided CARGO_TARGET_DIR.
    let current = std::env::current_exe()
        .ok()
        .and_then(|path| {
            path.parent()
                .and_then(Path::parent)
                .map(|path| path.join("dao"))
        })
        .unwrap_or_default();
    assert!(
        current.is_file(),
        "daemon test binary was not found at either {} or {}",
        compiled.display(),
        current.display()
    );
    current
}

struct Harness {
    _serial: MutexGuard<'static, ()>,
    child: Child,
    root: PathBuf,
    socket: PathBuf,
    repository: PathBuf,
    config: PathBuf,
    extra_env: Vec<(String, String)>,
}

impl Harness {
    fn start() -> Self {
        Self::start_with_config("examples/tui-mock.edn")
    }

    fn start_with_config(config: &str) -> Self {
        Self::start_with_env(config, &[])
    }

    fn start_with_env(config: &str, extra_env: &[(&str, &str)]) -> Self {
        let serial = FAULT_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let repository = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .unwrap()
            .to_path_buf();
        let suffix = Uuid::new_v4().simple().to_string();
        let root = PathBuf::from("/tmp").join(format!("df-{}", &suffix[..8]));
        let runtime = root.join("r");
        let state = root.join("s");
        let workspace = root.join("w");
        fs::create_dir_all(&runtime).unwrap();
        fs::create_dir_all(&state).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        let socket = runtime.join("daemon.sock");
        let config = repository.join(config);
        let extra_env: Vec<_> = extra_env
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect();
        let binary = daemon_binary();
        let mut command = Command::new(&binary);
        command
            .arg("daemon")
            .arg("serve")
            .arg("--repository-root")
            .arg(&repository)
            .arg("--config")
            .arg(&config)
            .current_dir(&repository)
            .env("QI_AGENT_RUNTIME_DIR", &runtime)
            .env("QI_AGENT_STATE_DIR", &state)
            .env("QI_AGENT_REPOSITORY_ROOT", &repository)
            .env(
                "QI_AGENT_HOME",
                fs::canonicalize(&root).unwrap().join("home"),
            )
            .env(
                "QI_AGENT_PRESET_USER_ROOT",
                fs::canonicalize(&root).unwrap().join("presets"),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());
        for (key, value) in &extra_env {
            command.env(key, value);
        }
        let mut child = command.spawn().unwrap_or_else(|error| {
            panic!(
                "failed to start daemon test binary {}: {error}",
                binary.display()
            )
        });
        let started = Instant::now();
        while UnixStream::connect(&socket).is_err() {
            if let Some(status) = child.try_wait().unwrap() {
                panic!("daemon exited before creating its socket: {status}");
            }
            assert!(
                started.elapsed() < PROCESS_TIMEOUT,
                "daemon socket did not become connectable"
            );
            thread::sleep(Duration::from_millis(25));
        }
        Self {
            _serial: serial,
            child,
            root,
            socket,
            repository,
            config,
            extra_env,
        }
    }

    fn workspace(&self) -> PathBuf {
        self.root.join("w")
    }

    fn kill_and_restart_daemon(&mut self) {
        self.child.kill().unwrap();
        self.child.wait().unwrap();
        self.restart_daemon();
    }

    fn restart_daemon(&mut self) {
        let binary = daemon_binary();
        let mut command = Command::new(&binary);
        command
            .arg("daemon")
            .arg("serve")
            .arg("--repository-root")
            .arg(&self.repository)
            .arg("--config")
            .arg(&self.config)
            .current_dir(&self.repository)
            .env("QI_AGENT_RUNTIME_DIR", self.root.join("r"))
            .env("QI_AGENT_STATE_DIR", self.root.join("s"))
            .env("QI_AGENT_REPOSITORY_ROOT", &self.repository)
            .env(
                "QI_AGENT_HOME",
                fs::canonicalize(&self.root).unwrap().join("home"),
            )
            .env(
                "QI_AGENT_PRESET_USER_ROOT",
                fs::canonicalize(&self.root).unwrap().join("presets"),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());
        for (key, value) in &self.extra_env {
            command.env(key, value);
        }
        self.child = command.spawn().unwrap_or_else(|error| {
            panic!(
                "failed to restart daemon test binary {}: {error}",
                binary.display()
            )
        });
        let started = Instant::now();
        loop {
            if UnixStream::connect(&self.socket).is_ok() {
                break;
            }
            if let Some(status) = self.child.try_wait().unwrap() {
                panic!("restarted daemon exited early: {status}");
            }
            assert!(
                started.elapsed() < PROCESS_TIMEOUT,
                "restarted daemon did not accept connections"
            );
            thread::sleep(Duration::from_millis(25));
        }
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none()
            && let Ok(mut stream) = UnixStream::connect(&self.socket)
        {
            let _ = serde_json::to_writer(
                &mut stream,
                &json!({
                    "version": 1,
                    "type": "command",
                    "request_id": "cleanup-request",
                    "client_id": "cleanup",
                    "command_id": "cleanup",
                    "agent_id": null,
                    "method": "daemon.shutdown",
                    "params": {}
                }),
            );
            let _ = stream.write_all(b"\n");
            let _ = stream.flush();
            let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
            let mut response = String::new();
            let _ = BufReader::new(stream).read_line(&mut response);
        }
        let started = Instant::now();
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if started.elapsed() < Duration::from_secs(5) => {
                    thread::sleep(Duration::from_millis(25));
                }
                Ok(None) => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    break;
                }
                Err(_) => break,
            }
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn desktop_shutdown_preserves_sessions_but_not_explicit_stops_or_archives() {
    let parent = std::process::id().to_string();
    let run_id = Uuid::new_v4().to_string();
    let mut harness = Harness::start_with_env(
        "examples/tui-mock.edn",
        &[
            ("QI_AGENT_DESKTOP_PARENT_PID", &parent),
            ("QI_AGENT_DESKTOP_RUN_ID", &run_id),
        ],
    );
    let mut client = TestClient::connect(&harness.socket, "desktop-persistence").unwrap();
    let mut created = Vec::new();
    for index in 0..3 {
        let value = client
            .call(
                None,
                "agent.create",
                json!({"workspace": harness.workspace()}),
                Some(&format!("create-{index}")),
            )
            .unwrap();
        let id = value["agent"]["agent_id"].as_str().unwrap().to_owned();
        client
            .call(Some(&id), "agent.attach", json!({}), None)
            .unwrap();
        created.push((id, value));
    }
    let id = &created[0].0;
    client
        .call(
            Some(id),
            "session.rename",
            json!({"name":"Desktop saved session"}),
            Some("rename"),
        )
        .unwrap();
    client
        .call(
            Some(id),
            "session.preferences.set",
            json!({"response_detail":"short"}),
            Some("preference"),
        )
        .unwrap();
    let saved = client
        .call(Some(id), "session.snapshot", json!({}), None)
        .unwrap();
    let session_path = PathBuf::from(created[0].1["agent"]["session_path"].as_str().unwrap());
    let transcript = fs::read_to_string(&session_path).unwrap();
    client
        .call(
            Some(&created[1].0),
            "agent.stop",
            json!({}),
            Some("explicit-stop"),
        )
        .unwrap();
    let archive_source = PathBuf::from(created[2].1["agent"]["session_path"].as_str().unwrap());
    let archive = harness
        .workspace()
        .join(".qi-agent/archive/sessions/archived.jsonl");
    client
        .call(
            None,
            "session.archive",
            json!({"session_path":archive_source,"archive_path":archive}),
            Some("archive"),
        )
        .unwrap();
    // An unconfirmed task must not become a fresh continuation after shutdown.
    let database = harness.root.join("s/supervisor.sqlite");
    rusqlite::Connection::open(&database).unwrap().execute(
        "INSERT INTO tasks(task_id,agent_id,run_id,status,created_at_ms,updated_at_ms) VALUES('unfinished',?1,'unfinished','running',1,1)",
        [id]).unwrap();
    {
        // Child work has its own agent id in the private desktop database.
        let connection = rusqlite::Connection::open(&database).unwrap();
        for (owner, status) in [(id.as_str(), "active"), ("child-fixture", "paused")] {
            connection.execute(
                "INSERT INTO tasks(task_id,agent_id,run_id,status,created_at_ms,updated_at_ms) VALUES(?1,?1,?1,'running',1,1)",
                [owner]).unwrap();
            connection.execute(
                "INSERT INTO goals(goal_id,agent_id,objective,status,max_continuations,created_at_ms,updated_at_ms) VALUES(?1,?1,'fixture',?2,2,1,1)",
                [owner, status]).unwrap();
            connection.execute(
                "INSERT INTO goal_runs(request_id,goal_id,status,created_at_ms) VALUES(?1,?1,'running',1)",
                [owner]).unwrap();
        }
        connection.execute_batch(
            "INSERT INTO tasks(task_id,agent_id,status,created_at_ms,updated_at_ms) VALUES('done','child-fixture','completed',1,1);
             INSERT INTO goals(goal_id,agent_id,objective,status,max_continuations,created_at_ms,updated_at_ms) VALUES('done','child-fixture','fixture','completed',2,1,1);
             INSERT INTO goal_runs(request_id,goal_id,status,created_at_ms) VALUES('done','done','completed',1);").unwrap();
    }
    client
        .call(None, "daemon.shutdown", json!({}), Some("desktop-shutdown"))
        .unwrap();
    drop(client);
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    loop {
        if let Some(exit) = harness.child.try_wait().unwrap() {
            assert!(exit.success());
            break;
        }
        assert!(Instant::now() < deadline, "desktop daemon failed to exit");
        thread::sleep(Duration::from_millis(20));
    }
    let receipt: Value =
        serde_json::from_slice(&fs::read(harness.root.join("r/desktop-shutdown.json")).unwrap())
            .unwrap();
    assert_eq!(receipt["ok"], true);
    assert_eq!(receipt["run_id"], run_id);
    // Reopen through a fresh desktop socket directory, as the actual shell does.
    fs::remove_dir_all(harness.root.join("r")).unwrap();
    fs::create_dir(harness.root.join("r")).unwrap();
    harness
        .extra_env
        .iter_mut()
        .find(|(key, _)| key == "QI_AGENT_DESKTOP_RUN_ID")
        .unwrap()
        .1 = Uuid::new_v4().to_string();
    harness.restart_daemon();
    let mut restored = TestClient::connect(&harness.socket, "desktop-restored").unwrap();
    let agents = restored.call(None, "agent.list", json!({}), None).unwrap();
    let agents = agents.as_array().unwrap();
    assert_eq!(
        agents.len(),
        3,
        "shutdown must not delete or duplicate agent identities"
    );
    let dormant = agents
        .iter()
        .find(|agent| agent["agent_id"] == *id)
        .unwrap();
    assert_eq!(
        dormant["status"], "inactive",
        "ordinary desktop close must keep sessions resumable"
    );
    assert_eq!(dormant["inactive_reason"], "desktop-shutdown");
    for stopped_id in [&created[1].0, &created[2].0] {
        assert_eq!(
            agents
                .iter()
                .find(|agent| agent["agent_id"] == **stopped_id)
                .unwrap()["status"],
            "stopped"
        );
        assert!(
            restored
                .call(Some(stopped_id), "agent.attach", json!({}), None)
                .is_err()
        );
    }
    let attached = restored
        .call(Some(id), "agent.attach", json!({}), None)
        .unwrap();
    assert_eq!(attached["snapshot"]["session_id"], saved["session_id"]);
    assert_eq!(
        restored
            .call(
                Some(id),
                "session.preferences",
                json!({}),
                Some("read-preference")
            )
            .unwrap()["response_detail"],
        "short"
    );
    assert!(
        fs::read_to_string(&session_path)
            .unwrap()
            .starts_with(&transcript)
    );
    let agents = restored.call(None, "agent.list", json!({}), None).unwrap();
    let resumed = agents
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent["agent_id"] == *id)
        .unwrap();
    for key in ["agent_id", "worker_id", "session_path", "config_path"] {
        assert_eq!(
            resumed[key], created[0].1["agent"][key],
            "identity changed: {key}"
        );
    }
    let status: String = rusqlite::Connection::open(&database)
        .unwrap()
        .query_row(
            "SELECT status FROM tasks WHERE task_id='unfinished'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(status, "uncertain");
    let connection = rusqlite::Connection::open(&database).unwrap();
    for owner in [id.as_str(), "child-fixture"] {
        for query in [
            "SELECT status FROM tasks WHERE task_id=?1",
            "SELECT status FROM goals WHERE goal_id=?1",
            "SELECT status FROM goal_runs WHERE request_id=?1",
        ] {
            let status: String = connection
                .query_row(query, [owner], |row| row.get(0))
                .unwrap();
            assert_eq!(
                status, "uncertain",
                "unfinished root/child work must not be replayed: {owner}"
            );
            let done: String = connection
                .query_row(query, ["done"], |row| row.get(0))
                .unwrap();
            assert_eq!(done, "completed", "terminal work must remain settled");
        }
    }
}

#[test]
fn web_shutdown_preserves_sessions_and_old_receipts_cannot_stop_a_new_daemon() {
    let mut harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "web-shutdown").unwrap();
    assert!(
        client
            .call(
                None,
                "daemon.shutdown",
                json!({"preserve_sessions":"true"}),
                Some("invalid-mode")
            )
            .is_err()
    );
    thread::sleep(Duration::from_millis(80));
    assert!(harness.child.try_wait().unwrap().is_none());
    let mut ids = Vec::new();
    for index in 0..2 {
        let created = client
            .call(
                None,
                "agent.create",
                json!({"workspace":harness.workspace()}),
                Some(&format!("web-create-{index}")),
            )
            .unwrap();
        ids.push(created["agent"]["agent_id"].as_str().unwrap().to_owned());
    }
    client
        .call(Some(&ids[1]), "agent.attach", json!({}), None)
        .unwrap();
    client
        .call(
            Some(&ids[1]),
            "agent.stop",
            json!({}),
            Some("explicit-stop"),
        )
        .unwrap();
    let accepted = client
        .call(
            None,
            "daemon.shutdown",
            json!({"preserve_sessions":true}),
            Some("web-close"),
        )
        .unwrap();
    drop(client);
    let wait_for_exit = |harness: &mut Harness| {
        let deadline = Instant::now() + PROCESS_TIMEOUT;
        loop {
            if let Some(exit) = harness.child.try_wait().unwrap() {
                assert!(exit.success());
                break;
            }
            assert!(Instant::now() < deadline, "daemon did not finish shutdown");
            thread::sleep(Duration::from_millis(20));
        }
    };
    wait_for_exit(&mut harness);
    let path = PathBuf::from(accepted["receipt_path"].as_str().unwrap());
    let receipt: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(receipt["shutdown_id"], accepted["shutdown_id"]);
    assert_eq!(receipt["preserve_sessions"], true);
    assert_eq!(receipt["ok"], true);
    assert_eq!(receipt["errors"], json!([]));
    assert_eq!(
        fs::metadata(path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    harness.restart_daemon();
    let mut replay = TestClient::connect(&harness.socket, "web-shutdown").unwrap();
    assert_eq!(
        replay
            .call(
                None,
                "daemon.shutdown",
                json!({"preserve_sessions":true}),
                Some("web-close")
            )
            .unwrap(),
        accepted
    );
    drop(replay);
    thread::sleep(Duration::from_millis(80));
    assert!(
        harness.child.try_wait().unwrap().is_none(),
        "old receipt must not stop new daemon"
    );
    let mut restored = TestClient::connect(&harness.socket, "web-shutdown").unwrap();
    assert!(
        restored
            .call(None, "daemon.shutdown", json!({}), Some("web-close"))
            .is_err()
    );
    let agents = restored.call(None, "agent.list", json!({}), None).unwrap();
    let agents = agents.as_array().unwrap();
    assert_eq!(
        agents.iter().find(|a| a["agent_id"] == ids[0]).unwrap()["status"],
        "inactive"
    );
    assert_eq!(
        agents.iter().find(|a| a["agent_id"] == ids[1]).unwrap()["status"],
        "stopped"
    );
    restored
        .call(Some(&ids[0]), "agent.attach", json!({}), None)
        .unwrap();
    assert!(
        restored
            .call(Some(&ids[1]), "agent.attach", json!({}), None)
            .is_err()
    );
    restored
        .call(
            None,
            "daemon.shutdown",
            json!({}),
            Some("explicit-shutdown"),
        )
        .unwrap();
    drop(restored);
    wait_for_exit(&mut harness);
    harness.restart_daemon();
    let mut after = TestClient::connect(&harness.socket, "web-after-explicit").unwrap();
    let agents = after.call(None, "agent.list", json!({}), None).unwrap();
    assert!(
        agents
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["status"] == "stopped")
    );
}

#[test]
fn preset_list_exposes_safe_display_metadata_for_mode_selection() {
    let harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "preset-list-client").unwrap();
    let presets = client.call(None, "preset.list", json!({}), None).unwrap();
    let presets = presets.as_array().unwrap();

    assert_eq!(
        presets
            .iter()
            .map(|preset| preset.get("id").and_then(Value::as_str).unwrap())
            .collect::<Vec<_>>(),
        vec!["standard", "ptc", "creator", "production", "computer-use"]
    );
    assert_eq!(
        presets[0].get("name").and_then(Value::as_str),
        Some("标准模式")
    );
    assert_eq!(
        presets[1].get("name").and_then(Value::as_str),
        Some("PTC 模式")
    );
    assert_eq!(
        presets[2].get("name").and_then(Value::as_str),
        Some("创造模式")
    );
    assert_eq!(
        presets[4].get("name").and_then(Value::as_str),
        Some("电脑操作")
    );
    assert!(presets.iter().all(|preset| {
        preset.get("description").and_then(Value::as_str).is_some()
            && preset.get("trust").and_then(Value::as_str) == Some("system")
            && preset.get("broken").is_none()
            && preset.get("directory").is_none()
            && preset.get("config_path").is_none()
    }));
}

#[test]
fn preset_list_marks_broken_user_entries_without_exposing_registry_details() {
    let root = PathBuf::from("/tmp").join(format!(
        "qi-agent-preset-list-{}",
        &Uuid::new_v4().simple().to_string()[..8]
    ));
    let broken = root.join("broken");
    fs::create_dir_all(&broken).unwrap();
    fs::write(broken.join("preset.edn"), "{:name \"Broken local mode\"}").unwrap();
    fs::write(broken.join("agent.edn"), "{:plugins [").unwrap();

    let harness = Harness::start_with_env(
        "examples/tui-mock.edn",
        &[("QI_AGENT_PRESET_USER_ROOT", root.to_str().unwrap())],
    );
    let mut client = TestClient::connect(&harness.socket, "broken-preset-list-client").unwrap();
    let presets = client.call(None, "preset.list", json!({}), None).unwrap();
    let entry = presets
        .as_array()
        .unwrap()
        .iter()
        .find(|preset| preset.get("id").and_then(Value::as_str) == Some("broken"))
        .unwrap();
    assert_eq!(entry.get("broken"), Some(&Value::Bool(true)));
    assert!(entry.get("directory").is_none());
    assert!(entry.get("config_path").is_none());
    assert!(!entry.to_string().contains(root.to_string_lossy().as_ref()));

    drop(client);
    drop(harness);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn creator_and_standard_sessions_are_isolated_and_survive_restart() {
    let mut harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "creator-isolation-client").unwrap();
    let workspace = harness.workspace();
    let standard = client
        .call(
            None,
            "agent.create",
            json!({"workspace": workspace, "preset_id": "standard"}),
            Some("create-standard-profile"),
        )
        .unwrap();
    let creator = client
        .call(
            None,
            "agent.create",
            json!({"workspace": workspace, "preset_id": "creator"}),
            Some("create-creator-profile"),
        )
        .unwrap();

    let standard_id = standard
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap();
    let creator_id = creator
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap();
    assert_ne!(standard_id, creator_id);
    let standard_snapshot = PathBuf::from(
        standard
            .pointer("/agent/config_path")
            .and_then(Value::as_str)
            .unwrap(),
    );
    let creator_snapshot = PathBuf::from(
        creator
            .pointer("/agent/config_path")
            .and_then(Value::as_str)
            .unwrap(),
    );
    assert_ne!(standard_snapshot, creator_snapshot);
    assert!(
        !fs::read_to_string(&standard_snapshot)
            .unwrap()
            .contains("qi.plugins.runtime-inspect")
    );
    assert!(
        fs::read_to_string(&creator_snapshot)
            .unwrap()
            .contains("qi.plugins.runtime-inspect")
    );

    drop(client);
    harness.kill_and_restart_daemon();
    let mut restarted = TestClient::connect(&harness.socket, "creator-restart-client").unwrap();
    let agents = restarted.call(None, "agent.list", json!({}), None).unwrap();
    for (id, preset_id, snapshot) in [
        (standard_id, "standard", &standard_snapshot),
        (creator_id, "creator", &creator_snapshot),
    ] {
        assert!(agents.as_array().unwrap().iter().any(|agent| {
            agent.get("agent_id").and_then(Value::as_str) == Some(id)
                && agent.get("preset_id").and_then(Value::as_str) == Some(preset_id)
                && agent.get("config_path").and_then(Value::as_str)
                    == Some(snapshot.to_string_lossy().as_ref())
        }));
    }
}

#[test]
fn agent_create_resolves_and_persists_a_preset_id() {
    let mut harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "preset-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({
                "workspace": harness.workspace(),
                "preset_id": "standard",
                "repl_backend": "babashka",
            }),
            Some("create-with-preset"),
        )
        .unwrap();

    assert_eq!(
        created.pointer("/agent/preset_id").and_then(Value::as_str),
        Some("standard")
    );
    let snapshot_config = PathBuf::from(
        created
            .pointer("/agent/config_path")
            .and_then(Value::as_str)
            .unwrap(),
    );
    assert!(snapshot_config.starts_with(fs::canonicalize(harness.root.join("s/workers")).unwrap()));
    assert!(snapshot_config.is_file());
    assert!(
        fs::read_to_string(&snapshot_config)
            .unwrap()
            .contains(":plugins")
    );

    harness.kill_and_restart_daemon();
    let mut restarted = TestClient::connect(&harness.socket, "preset-restart-client").unwrap();
    let agents = restarted.call(None, "agent.list", json!({}), None).unwrap();
    assert!(agents.as_array().unwrap().iter().any(|agent| {
        agent.get("preset_id").and_then(Value::as_str) == Some("standard")
            && agent.get("config_path").and_then(Value::as_str)
                == Some(snapshot_config.to_string_lossy().as_ref())
    }));
}

#[test]
fn user_preset_is_snapshotted_before_the_agent_starts() {
    let suffix = Uuid::new_v4().simple().to_string();
    let home = PathBuf::from("/tmp").join(format!("qi-agent-preset-home-{}", &suffix[..8]));
    let preset = home.join(".qi-agent/presets/custom");
    fs::create_dir_all(&preset).unwrap();
    fs::write(preset.join("preset.edn"), "{:name \"Custom\"}").unwrap();
    let repository = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .unwrap()
        .to_path_buf();
    let original = fs::read_to_string(repository.join("presets/standard/agent.edn")).unwrap();
    fs::write(preset.join("agent.edn"), &original).unwrap();

    let harness = Harness::start_with_env(
        "examples/tui-mock.edn",
        &[(
            "QI_AGENT_PRESET_USER_ROOT",
            preset.parent().unwrap().to_str().unwrap(),
        )],
    );
    let mut client = TestClient::connect(&harness.socket, "user-preset-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace_path": harness.root.join("user-preset-workspace"), "preset_id": "custom"}),
            Some("create-user-preset"),
        )
        .unwrap();
    let snapshot = PathBuf::from(
        created
            .pointer("/agent/config_path")
            .and_then(Value::as_str)
            .unwrap(),
    );
    let snapshotted = fs::read_to_string(&snapshot).unwrap();
    assert_eq!(
        fs::metadata(&snapshot).unwrap().permissions().mode() & 0o777,
        0o600
    );
    fs::write(preset.join("agent.edn"), "{:plugins [false]}").unwrap();
    assert_eq!(fs::read_to_string(&snapshot).unwrap(), snapshotted);
    assert_ne!(
        snapshotted,
        fs::read_to_string(preset.join("agent.edn")).unwrap()
    );
    let rejected = client
        .call(
            None,
            "agent.create",
            json!({"workspace_path": harness.root.join("invalid-user-preset-workspace"), "preset_id": "custom"}),
            Some("reject-invalid-user-preset"),
        )
        .unwrap_err();
    assert_eq!(
        rejected.pointer("/data/type"),
        Some(&json!("preset_validation_failed"))
    );

    drop(client);
    drop(harness);
    fs::remove_dir_all(home).unwrap();
}

#[test]
fn agent_create_rejects_arbitrary_config_paths() {
    let harness = Harness::start();
    let alternate_config = harness.repository.join("examples/daemon-goal-mock.edn");
    let mut client = TestClient::connect(&harness.socket, "unsafe-config-client").unwrap();
    let error = client
        .call(
            None,
            "agent.create",
            json!({
                "workspace": harness.workspace(),
                "config_path": alternate_config,
            }),
            Some("reject-arbitrary-config"),
        )
        .unwrap_err();
    assert!(
        error
            .get("message")
            .and_then(Value::as_str)
            .is_some_and(|message| message.contains("preset_id"))
    );
    assert_eq!(
        error.pointer("/data/type"),
        Some(&json!("config_path_not_allowed"))
    );
}

#[test]
fn agent_create_rejects_invalid_and_unknown_preset_ids() {
    let harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "invalid-preset-client").unwrap();
    for (command_id, preset_id, expected_type) in [
        ("reject-traversal-preset", "../agent", "invalid_preset_id"),
        ("reject-unknown-preset", "not-installed", "unknown_preset"),
    ] {
        let error = client
            .call(
                None,
                "agent.create",
                json!({"workspace": harness.workspace(), "preset_id": preset_id}),
                Some(command_id),
            )
            .unwrap_err();
        assert!(
            error.pointer("/data/type").and_then(Value::as_str) == Some(expected_type),
            "unexpected error: {error}"
        );
    }
    let type_error = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace(), "preset_id": 42}),
            Some("reject-non-string-preset"),
        )
        .unwrap_err();
    assert!(
        type_error
            .get("message")
            .and_then(Value::as_str)
            .is_some_and(|message| message.contains("must be a string"))
    );
    assert_eq!(
        type_error.pointer("/data/type"),
        Some(&json!("invalid_preset_id_type"))
    );
}

struct TestClient {
    reader: BufReader<UnixStream>,
    writer: BufWriter<UnixStream>,
    client_id: String,
    counter: u64,
}

#[test]
fn native_deadline_survives_daemon_restart_and_preserves_another_root() {
    let mut harness = Harness::start_with_env(
        "examples/daemon-approval-mock.edn",
        &[
            ("QI_AGENT_RUN_WALL_MS", "3000"),
            ("QI_AGENT_RUN_CANCEL_GRACE_MS", "200"),
        ],
    );
    let mut client = TestClient::connect(&harness.socket, "deadline-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("deadline-create"),
        )
        .unwrap();
    let agent = created["agent"]["agent_id"].as_str().unwrap().to_owned();
    let worker = created["agent"]["worker_id"].as_str().unwrap();
    let descriptor = harness
        .root
        .join("s/workers")
        .join(format!("{worker}.json"));
    let session = PathBuf::from(created["agent"]["session_path"].as_str().unwrap());
    let other_workspace = harness.root.join("other");
    fs::create_dir(&other_workspace).unwrap();
    let other = client
        .call(
            None,
            "agent.create",
            json!({"workspace":other_workspace}),
            Some("deadline-other-create"),
        )
        .unwrap();
    let other_worker = other["agent"]["worker_id"].as_str().unwrap();
    let other_descriptor = harness
        .root
        .join("s/workers")
        .join(format!("{other_worker}.json"));
    let read = |path: &Path| -> Value { serde_json::from_slice(&fs::read(path).unwrap()).unwrap() };
    let other_before = read(&other_descriptor);
    client
        .call(Some(&agent), "agent.attach", json!({}), None)
        .unwrap();
    client
        .call(
            Some(&agent),
            "turn.submit",
            json!({"message":"wait for approval"}),
            Some("deadline-submit"),
        )
        .unwrap();
    let journal_path = descriptor.with_extension("deadlines.json");
    let started = Instant::now();
    let journal = loop {
        let journal = read(&journal_path);
        if !journal["runs"].as_array().unwrap().is_empty() {
            break journal;
        }
        assert!(started.elapsed() < PROCESS_TIMEOUT);
        thread::sleep(Duration::from_millis(20));
    };
    let original_deadline = journal["runs"][0]["deadline_at_ms"].clone();
    let native_run = journal["runs"][0]["run_id"].as_str().unwrap().to_owned();
    assert_eq!(journal["generation"], 1);
    drop(client);
    harness.kill_and_restart_daemon();
    let mut replacement = TestClient::connect(&harness.socket, "deadline-after-restart").unwrap();
    replacement
        .call(None, "daemon.doctor", json!({}), None)
        .unwrap();
    let receipt_path = descriptor.with_extension("watchdog.json");
    loop {
        if receipt_path.exists() && read(&descriptor)["generation"].as_u64().unwrap_or(0) >= 2 {
            break;
        }
        assert!(started.elapsed() < PROCESS_TIMEOUT);
        thread::sleep(Duration::from_millis(20));
    }
    let receipt = read(&receipt_path);
    assert_eq!(receipt["runs"][0]["deadline_at_ms"], original_deadline);
    assert_eq!(receipt["generation"], 1);
    assert_eq!(receipt["status"], "uncertain");
    let other_after = read(&other_descriptor);
    assert_eq!(other_after["generation"], other_before["generation"]);
    assert_eq!(other_after["child_pid"], other_before["child_pid"]);
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    loop {
        let events: Vec<Value> = fs::read_to_string(&session)
            .unwrap()
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect();
        let terminal = events.iter().rev().find(|event| {
            event["type"] == "agent/run/end" && event["data"]["run-id"] == native_run
        });
        if terminal.is_some_and(|event| event["data"]["reason"] == "hard-wall-timeout") {
            assert_eq!(terminal.unwrap()["data"]["status"], "uncertain");
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    assert!(!harness.workspace().join("approval.txt").exists());
}

impl TestClient {
    fn connect(socket: &Path, client_id: &str) -> std::io::Result<Self> {
        let stream = UnixStream::connect(socket)?;
        stream.set_read_timeout(Some(CLIENT_TIMEOUT))?;
        Ok(Self {
            reader: BufReader::new(stream.try_clone()?),
            writer: BufWriter::new(stream),
            client_id: client_id.into(),
            counter: 0,
        })
    }

    fn call(
        &mut self,
        agent_id: Option<&str>,
        method: &str,
        params: Value,
        command_id: Option<&str>,
    ) -> Result<Value, Value> {
        self.counter += 1;
        let request_id = format!("request-{}", self.counter);
        serde_json::to_writer(
            &mut self.writer,
            &json!({
                "version": 1,
                "type": "command",
                "request_id": request_id,
                "client_id": self.client_id,
                "command_id": command_id,
                "agent_id": agent_id,
                "method": method,
                "params": params
            }),
        )
        .unwrap();
        self.writer.write_all(b"\n").unwrap();
        self.writer.flush().unwrap();
        loop {
            let mut line = String::new();
            let read = self.reader.read_line(&mut line).unwrap_or_else(|error| {
                panic!("daemon read failed while waiting for {method}: {error}")
            });
            assert_ne!(
                read, 0,
                "daemon connection reached EOF while waiting for {method}"
            );
            let envelope: Value = serde_json::from_str(&line).unwrap();
            if envelope.get("type").and_then(Value::as_str) == Some("response")
                && envelope.get("id").and_then(Value::as_str) == Some(&request_id)
            {
                return if envelope.get("ok").and_then(Value::as_bool) == Some(true) {
                    Ok(envelope.get("result").cloned().unwrap_or(Value::Null))
                } else {
                    Err(envelope.get("error").cloned().unwrap_or(Value::Null))
                };
            }
        }
    }
}

#[test]
fn idle_worker_is_passivated_without_deleting_session_and_hydrates_on_attach() {
    let harness = Harness::start_with_env(
        "examples/tui-mock.edn",
        &[("QI_AGENT_IDLE_EVICTION_MINUTES", "0.001")],
    );
    let mut client = TestClient::connect(&harness.socket, "idle-lifecycle-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-idle-agent"),
        )
        .unwrap();
    let agent_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    let session_id = created
        .pointer("/snapshot/session_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    let session_path = PathBuf::from(
        created
            .pointer("/agent/session_path")
            .and_then(Value::as_str)
            .unwrap(),
    );
    let generation = created
        .pointer("/snapshot/generation")
        .and_then(Value::as_u64)
        .unwrap();

    thread::sleep(Duration::from_millis(150));
    let update = client
        .call(None, "daemon.update", json!({}), Some("sweep-idle-agent"))
        .unwrap();
    assert!(
        update
            .get("idle_sweep")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .any(|entry| entry.get("evicted") == Some(&Value::Bool(true)))
    );
    assert!(session_path.is_file(), "idle eviction deleted the session");
    let agents = client.call(None, "agent.list", json!({}), None).unwrap();
    let inactive = agents
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent.get("agent_id").and_then(Value::as_str) == Some(&agent_id))
        .unwrap();
    assert_eq!(inactive.get("status"), Some(&json!("inactive")));
    assert_eq!(inactive.get("residency"), Some(&json!("inactive")));

    let attached = client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    assert_eq!(
        attached.pointer("/snapshot/session_id"),
        Some(&json!(session_id))
    );
    assert!(
        attached
            .pointer("/snapshot/generation")
            .and_then(Value::as_u64)
            .is_some_and(|value| value > generation)
    );
    assert_eq!(
        attached.pointer("/agent/residency"),
        Some(&json!("resident"))
    );
}

#[test]
fn active_schedule_pins_otherwise_idle_worker() {
    let harness = Harness::start_with_env(
        "examples/daemon-goal-mock.edn",
        &[("QI_AGENT_IDLE_EVICTION_MINUTES", "0.001")],
    );
    let mut client = TestClient::connect(&harness.socket, "schedule-pin-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-schedule-pin-agent"),
        )
        .unwrap();
    let agent_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    client
        .call(
            Some(&agent_id),
            "schedule.add",
            json!({"prompt": "run much later", "delay_ms": 60_000}),
            Some("add-schedule-pin"),
        )
        .unwrap();
    client
        .call(Some(&agent_id), "agent.detach", json!({}), None)
        .unwrap();
    thread::sleep(Duration::from_millis(150));
    let update = client
        .call(None, "daemon.update", json!({}), Some("sweep-schedule-pin"))
        .unwrap();
    let outcome = update
        .get("idle_sweep")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .unwrap();
    assert_eq!(outcome.get("evicted"), Some(&Value::Bool(false)));
    assert!(
        outcome
            .get("idle_pin_reasons")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .any(|reason| reason
                .as_str()
                .is_some_and(|value| value.starts_with("schedule:")))
    );
    let agents = client.call(None, "agent.list", json!({}), None).unwrap();
    let agent = agents
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent.get("agent_id").and_then(Value::as_str) == Some(&agent_id))
        .unwrap();
    assert_eq!(agent.get("residency"), Some(&json!("resident")));
}

#[test]
fn controller_is_exclusive_and_command_retry_is_idempotent() {
    let harness = Harness::start();
    let mut first = TestClient::connect(&harness.socket, "client-one").unwrap();
    let created = first
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-agent"),
        )
        .unwrap();
    let agent_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    let first_attach = first
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    assert_eq!(first_attach.get("controller"), Some(&Value::Bool(true)));

    let mut second = TestClient::connect(&harness.socket, "client-two").unwrap();
    let second_attach = second
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    assert_eq!(second_attach.get("controller"), Some(&Value::Bool(false)));
    let observer_error = second
        .call(
            Some(&agent_id),
            "turn.submit",
            json!({"message": "must not run"}),
            Some("observer-submit"),
        )
        .unwrap_err();
    assert!(
        observer_error
            .get("message")
            .and_then(Value::as_str)
            .unwrap()
            .contains("observer")
    );

    second
        .call(
            Some(&agent_id),
            "agent.take_control",
            json!({}),
            Some("take-control"),
        )
        .unwrap();
    let first_result = second
        .call(
            Some(&agent_id),
            "turn.submit",
            json!({"message": "idempotent prompt"}),
            Some("submit-once"),
        )
        .unwrap();
    let replayed = second
        .call(
            Some(&agent_id),
            "turn.submit",
            json!({"message": "idempotent prompt"}),
            Some("submit-once"),
        )
        .unwrap();
    assert_eq!(first_result, replayed);
    assert!(
        first
            .call(
                Some(&agent_id),
                "turn.submit",
                json!({"message": "old controller must not run"}),
                Some("old-controller-submit"),
            )
            .is_err()
    );

    thread::sleep(Duration::from_millis(400));
    let snapshot = second
        .call(Some(&agent_id), "session.snapshot", json!({}), None)
        .unwrap();
    let matching_user_messages = snapshot
        .get("events")
        .and_then(Value::as_array)
        .unwrap()
        .iter()
        .filter(|event| {
            event.pointer("/data/message/role").and_then(Value::as_str) == Some("user")
                && event
                    .pointer("/data/message/content")
                    .and_then(Value::as_str)
                    == Some("idempotent prompt")
        })
        .count();
    assert_eq!(matching_user_messages, 1);

    second
        .call(Some(&agent_id), "agent.stop", json!({}), Some("stop-agent"))
        .unwrap();
    second
        .call(None, "daemon.shutdown", json!({}), Some("shutdown"))
        .unwrap();
}

#[test]
fn settings_mutations_require_controller_and_are_journaled() {
    let root = PathBuf::from("/tmp").join(format!(
        "qi-authority-{}",
        &Uuid::new_v4().simple().to_string()[..8]
    ));
    fs::create_dir_all(&root).unwrap();
    let config = root.join("settings.edn");
    fs::write(
        &config,
        r#"{:plugins [{:ns qi.plugins.session}
      {:ns qi.plugins.model-registry} {:ns qi.plugins.auth-store}
      {:ns qi.plugins.provider-settings} {:ns qi.plugins.remote-registry}
      {:ns qi.plugins.approval :config {:mode :deny}}
      {:ns qi.plugins.runtime} {:ns qi.plugins.remote-api}]}"#,
    )
    .unwrap();
    let settings = root.join("providers.json");
    fs::write(
        &settings,
        json!({"version":1,"providers":[{"id":"review",
      "protocol":"openai-completions","baseUrl":"https://example.invalid/v1",
      "models":[{"id":"mock","thinkingLevels":["low","high"],"defaultThinkingLevel":"low"}]}]})
        .to_string(),
    )
    .unwrap();
    fs::set_permissions(&settings, fs::Permissions::from_mode(0o600)).unwrap();
    let harness = Harness::start_with_env(
        config.to_str().unwrap(),
        &[(
            "QI_AGENT_PROVIDER_SETTINGS_FILE",
            settings.to_str().unwrap(),
        )],
    );
    let mut owner = TestClient::connect(&harness.socket, "settings-owner").unwrap();
    let created = owner
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("create"),
        )
        .unwrap();
    let agent = created["agent"]["agent_id"].as_str().unwrap();
    owner
        .call(Some(agent), "agent.attach", json!({}), None)
        .unwrap();
    let mut observer = TestClient::connect(&harness.socket, "settings-observer").unwrap();
    assert_eq!(
        observer
            .call(Some(agent), "agent.attach", json!({}), None)
            .unwrap()["controller"],
        false
    );
    for (method, params) in [
        ("policy.select", json!({"mode":"allow"})),
        ("model.thinking.select", json!({"level":"high"})),
        ("provider.settings.reload", json!({})),
    ] {
        let denied = observer
            .call(Some(agent), method, params.clone(), Some(method))
            .unwrap_err();
        assert!(denied["message"].as_str().unwrap().contains("observer"));
        owner
            .call(Some(agent), method, params, Some(method))
            .unwrap();
        let status = owner
            .call(None, "command.status", json!({"command_id":method}), None)
            .unwrap();
        assert_eq!(status["status"], "completed");
        assert_eq!(
            observer
                .call(None, "command.status", json!({"command_id":method}), None)
                .unwrap()["status"],
            "failed"
        );
    }
    let denied = observer
        .call(
            Some(agent),
            "plugin.unreviewed-write",
            json!({}),
            Some("unknown"),
        )
        .unwrap_err();
    assert!(denied["message"].as_str().unwrap().contains("observer"));
    assert_eq!(
        owner
            .call(Some(agent), "policy.status", json!({}), None)
            .unwrap()["mode"],
        "allow"
    );
    assert_eq!(
        owner
            .call(Some(agent), "model.list", json!({}), None)
            .unwrap()["current"]["thinking-level"],
        "high"
    );
    drop(observer);
    drop(owner);
    drop(harness);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn retained_child_is_listed_attachable_and_has_its_own_repl() {
    let harness = Harness::start_with_config("examples/daemon-subagent-mock.edn");
    let mut client = TestClient::connect(&harness.socket, "child-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-root"),
        )
        .unwrap();
    let root_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    client
        .call(
            Some(&root_id),
            "agent.attach",
            json!({"agent_id": root_id}),
            None,
        )
        .unwrap();
    client
        .call(
            Some(&root_id),
            "turn.submit",
            json!({"message": "spawn the child"}),
            Some("spawn-child-turn"),
        )
        .unwrap();

    let started = Instant::now();
    let child_id = loop {
        let agents = client.call(None, "agent.list", json!({}), None).unwrap();
        if let Some(child) = agents
            .as_array()
            .unwrap()
            .iter()
            .find(|agent| agent.get("is_child") == Some(&Value::Bool(true)))
        {
            break child
                .get("agent_id")
                .and_then(Value::as_str)
                .unwrap()
                .to_owned();
        }
        assert!(started.elapsed() < PROCESS_TIMEOUT);
        thread::sleep(Duration::from_millis(50));
    };

    let mut cli = TestClient::connect(&harness.socket, "stop-child-client").unwrap();
    let child_hint = cli
        .call(
            Some(&child_id),
            "agent.stop",
            json!({"claim_if_free": true}),
            Some("direct-child"),
        )
        .unwrap_err();
    assert_eq!(child_hint["data"]["type"], "subagent_attach_required");
    let denied = cli
        .call(
            Some(&child_id),
            "agent.stop",
            json!({}),
            Some("ordinary-child"),
        )
        .unwrap_err();
    assert!(denied["message"].as_str().unwrap().contains("observer"));
    let attached = client
        .call(
            Some(&child_id),
            "agent.attach",
            json!({"agent_id": child_id}),
            None,
        )
        .unwrap();
    assert_eq!(attached.pointer("/agent/is_child"), Some(&json!(true)));
    assert_eq!(
        attached.pointer("/snapshot/agent_id"),
        Some(&json!(child_id))
    );
    let repl = client
        .call(
            Some(&child_id),
            "repl.eval",
            json!({"code": "(def child-only 88)", "replay_safe": false}),
            Some("child-repl-definition"),
        )
        .unwrap();
    assert_eq!(repl.get("ok"), Some(&json!(true)));
    assert!(
        repl.get("namespace")
            .and_then(Value::as_str)
            .unwrap()
            .contains(&child_id)
    );

    client
        .call(
            Some(&root_id),
            "agent.message.send",
            json!({"to": child_id, "message": "follow up after completion"}),
            Some("message-child"),
        )
        .unwrap();
    thread::sleep(Duration::from_millis(300));
    let child_snapshot = client
        .call(Some(&child_id), "session.snapshot", json!({}), None)
        .unwrap();
    assert!(
        child_snapshot
            .get("events")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .any(
                |event| event.pointer("/data/message").and_then(Value::as_str)
                    == Some("follow up after completion")
            )
    );

    client
        .call(Some(&root_id), "agent.stop", json!({}), Some("stop-root"))
        .unwrap();
    client
        .call(
            None,
            "daemon.shutdown",
            json!({}),
            Some("shutdown-child-test"),
        )
        .unwrap();
}

#[test]
fn idle_retained_child_passivates_and_hydrates_on_demand() {
    let harness = Harness::start_with_env(
        "examples/daemon-subagent-mock.edn",
        &[("QI_AGENT_IDLE_EVICTION_MINUTES", "0.001")],
    );
    let mut client = TestClient::connect(&harness.socket, "child-idle-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-child-idle-root"),
        )
        .unwrap();
    let root_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    client
        .call(
            Some(&root_id),
            "agent.attach",
            json!({"agent_id": root_id}),
            None,
        )
        .unwrap();
    client
        .call(
            Some(&root_id),
            "turn.submit",
            json!({"message": "spawn the child"}),
            Some("spawn-idle-child"),
        )
        .unwrap();
    let started = Instant::now();
    let child_id = loop {
        let agents = client.call(None, "agent.list", json!({}), None).unwrap();
        if let Some(child) = agents.as_array().unwrap().iter().find(|agent| {
            agent.get("is_child") == Some(&Value::Bool(true))
                && agent.get("status") == Some(&json!("completed"))
        }) {
            break child
                .get("agent_id")
                .and_then(Value::as_str)
                .unwrap()
                .to_owned();
        }
        assert!(started.elapsed() < PROCESS_TIMEOUT);
        thread::sleep(Duration::from_millis(50));
    };

    thread::sleep(Duration::from_millis(150));
    let update = client
        .call(
            None,
            "daemon.update",
            json!({}),
            Some("passivate-idle-child"),
        )
        .unwrap();
    assert!(
        update
            .get("idle_sweep")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .flat_map(|entry| {
                entry
                    .get("child_passivations")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
            })
            .any(|entry| entry.get("agent_id").and_then(Value::as_str) == Some(&child_id))
    );
    let agents = client.call(None, "agent.list", json!({}), None).unwrap();
    let passive = agents
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent.get("agent_id").and_then(Value::as_str) == Some(&child_id))
        .unwrap();
    assert_eq!(passive.get("status"), Some(&json!("inactive")));
    assert_eq!(passive.get("residency"), Some(&json!("inactive")));

    let attached = client
        .call(
            Some(&child_id),
            "agent.attach",
            json!({"agent_id": child_id}),
            None,
        )
        .unwrap();
    assert_eq!(
        attached.pointer("/snapshot/agent_id"),
        Some(&json!(child_id))
    );
    let agents = client.call(None, "agent.list", json!({}), None).unwrap();
    let hydrated = agents
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent.get("agent_id").and_then(Value::as_str) == Some(&child_id))
        .unwrap();
    assert_eq!(hydrated.get("residency"), Some(&json!("resident")));
}

#[test]
fn cross_root_message_is_durable_before_ack_and_deduplicated() {
    let harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "message-client").unwrap();
    let first = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace(), "name": "sender"}),
            Some("create-sender"),
        )
        .unwrap();
    let second = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace(), "name": "receiver"}),
            Some("create-receiver"),
        )
        .unwrap();
    let sender = first.pointer("/agent/agent_id").unwrap().as_str().unwrap();
    let receiver = second.pointer("/agent/agent_id").unwrap().as_str().unwrap();
    client
        .call(
            Some(sender),
            "agent.attach",
            json!({"agent_id": sender}),
            None,
        )
        .unwrap();
    client
        .call(
            Some(receiver),
            "agent.attach",
            json!({"agent_id": receiver}),
            None,
        )
        .unwrap();

    let delivered = client
        .call(
            Some(sender),
            "agent.message.send",
            json!({"to": receiver, "message": "durable cross-root hello"}),
            Some("cross-root-message"),
        )
        .unwrap();
    assert_eq!(delivered.get("accepted"), Some(&json!(true)));
    assert_eq!(delivered.pointer("/delivery/accepted"), Some(&json!(true)));
    let replayed = client
        .call(
            Some(sender),
            "agent.message.send",
            json!({"to": receiver, "message": "durable cross-root hello"}),
            Some("cross-root-message"),
        )
        .unwrap();
    assert_eq!(delivered, replayed);

    let receiver_snapshot = client
        .call(Some(receiver), "session.snapshot", json!({}), None)
        .unwrap();
    let received: Vec<_> = receiver_snapshot
        .get("events")
        .and_then(Value::as_array)
        .unwrap()
        .iter()
        .filter(|event| {
            event.get("type").and_then(Value::as_str) == Some("agent/message/received")
                && event.pointer("/data/message").and_then(Value::as_str)
                    == Some("durable cross-root hello")
        })
        .collect();
    assert_eq!(received.len(), 1);
    assert_eq!(
        received[0].pointer("/data/from").and_then(Value::as_str),
        Some(sender)
    );
    assert_eq!(
        received[0]
            .pointer("/data/message_id")
            .and_then(Value::as_str),
        delivered.get("message_id").and_then(Value::as_str)
    );

    let sender_snapshot = client
        .call(Some(sender), "session.snapshot", json!({}), None)
        .unwrap();
    assert!(
        sender_snapshot
            .get("events")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .any(|event| {
                event.get("type").and_then(Value::as_str) == Some("agent/message/sent")
                    && event.pointer("/data/to").and_then(Value::as_str) == Some(receiver)
            })
    );

    client
        .call(
            None,
            "daemon.shutdown",
            json!({}),
            Some("shutdown-message-test"),
        )
        .unwrap();
}

#[test]
fn worker_crash_increments_generation_and_restores_only_durable_repl_state() {
    let harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "recovery-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-recovery-agent"),
        )
        .unwrap();
    let agent_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    client
        .call(
            Some(&agent_id),
            "repl.eval",
            json!({"code": "(def crash-safe 41)", "replay_safe": true}),
            Some("safe-definition"),
        )
        .unwrap();
    client
        .call(
            Some(&agent_id),
            "repl.eval",
            json!({"code": "(def transient-definition 9)", "replay_safe": false}),
            Some("transient-definition"),
        )
        .unwrap();
    client
        .call(
            Some(&agent_id),
            "state.put",
            json!({"key": "checkpoint", "value": {"step": 3}}),
            Some("durable-checkpoint"),
        )
        .unwrap();

    let doctor = client.call(None, "daemon.doctor", json!({}), None).unwrap();
    let child_pid = doctor
        .pointer("/workers/0/child_pid")
        .and_then(Value::as_u64)
        .unwrap();
    assert!(
        Command::new("kill")
            .arg("-9")
            .arg(child_pid.to_string())
            .status()
            .unwrap()
            .success()
    );

    let started = Instant::now();
    loop {
        let doctor = client.call(None, "daemon.doctor", json!({}), None).unwrap();
        let generation = doctor
            .pointer("/workers/0/generation")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let status = doctor
            .pointer("/workers/0/status")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if generation > 1 && status == "idle" {
            break;
        }
        assert!(
            started.elapsed() < PROCESS_TIMEOUT,
            "worker did not recover: {doctor}"
        );
        thread::sleep(Duration::from_millis(50));
    }

    let safe = client
        .call(
            Some(&agent_id),
            "repl.eval",
            json!({"code": "(+ crash-safe 1)"}),
            Some("verify-safe-definition"),
        )
        .unwrap();
    assert_eq!(safe.get("value"), Some(&json!("42")));
    let transient = client
        .call(
            Some(&agent_id),
            "repl.eval",
            json!({"code": "transient-definition"}),
            Some("verify-transient-definition"),
        )
        .unwrap();
    assert_eq!(transient.get("ok"), Some(&json!(false)));
    let checkpoint = client
        .call(
            Some(&agent_id),
            "state.get",
            json!({"key": "checkpoint"}),
            None,
        )
        .unwrap();
    assert_eq!(checkpoint.pointer("/value/step"), Some(&json!(3)));

    client
        .call(
            None,
            "daemon.shutdown",
            json!({}),
            Some("shutdown-recovery-test"),
        )
        .unwrap();
}

#[test]
fn daemon_crash_adopts_the_same_worker_and_preserves_live_repl() {
    let mut harness = Harness::start();
    let mut first = TestClient::connect(&harness.socket, "before-daemon-crash").unwrap();
    let created = first
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-adoption-agent"),
        )
        .unwrap();
    let agent_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    first
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    first
        .call(
            Some(&agent_id),
            "repl.eval",
            json!({"code": "(def daemon-survivor 73)", "replay_safe": false}),
            Some("define-daemon-survivor"),
        )
        .unwrap();
    let before = first.call(None, "daemon.doctor", json!({}), None).unwrap();
    let proxy_pid = before
        .pointer("/workers/0/pid")
        .and_then(Value::as_u64)
        .unwrap();
    let child_pid = before
        .pointer("/workers/0/child_pid")
        .and_then(Value::as_u64)
        .unwrap();
    drop(first);

    harness.kill_and_restart_daemon();
    assert!(
        Command::new("kill")
            .arg("-0")
            .arg(proxy_pid.to_string())
            .status()
            .unwrap()
            .success()
    );
    assert!(
        Command::new("kill")
            .arg("-0")
            .arg(child_pid.to_string())
            .status()
            .unwrap()
            .success()
    );

    let mut second = TestClient::connect(&harness.socket, "after-daemon-crash").unwrap();
    let attached = second
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    assert_eq!(attached.pointer("/snapshot/generation"), Some(&json!(1)));
    second
        .call(
            Some(&agent_id),
            "agent.take_control",
            json!({}),
            Some("take-control-after-adoption"),
        )
        .unwrap();
    let repl = second
        .call(
            Some(&agent_id),
            "repl.eval",
            json!({"code": "daemon-survivor"}),
            Some("read-daemon-survivor"),
        )
        .unwrap();
    assert_eq!(repl.get("value"), Some(&json!("73")));
    let after = second.call(None, "daemon.doctor", json!({}), None).unwrap();
    assert_eq!(after.pointer("/workers/0/pid"), Some(&json!(proxy_pid)));
    assert_eq!(
        after.pointer("/workers/0/child_pid"),
        Some(&json!(child_pid))
    );

    second
        .call(
            None,
            "daemon.shutdown",
            json!({}),
            Some("shutdown-adoption-test"),
        )
        .unwrap();
}

#[test]
fn mutation_interrupted_by_worker_crash_remains_uncertain_and_is_not_replayed() {
    let harness = Harness::start();
    let mut controller = TestClient::connect(&harness.socket, "uncertain-client").unwrap();
    let created = controller
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-uncertain-agent"),
        )
        .unwrap();
    let agent_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    controller
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    let doctor = controller
        .call(None, "daemon.doctor", json!({}), None)
        .unwrap();
    let child_pid = doctor
        .pointer("/workers/0/child_pid")
        .and_then(Value::as_u64)
        .unwrap();

    let socket = harness.socket.clone();
    let in_flight_agent = agent_id.clone();
    let request = thread::spawn(move || {
        let mut client = TestClient::connect(&socket, "uncertain-client").unwrap();
        client.call(
            Some(&in_flight_agent),
            "repl.eval",
            json!({"code": "(do (Thread/sleep 5000) :finished)"}),
            Some("interrupted-mutation"),
        )
    });
    thread::sleep(Duration::from_millis(250));
    assert!(
        Command::new("kill")
            .arg("-9")
            .arg(child_pid.to_string())
            .status()
            .unwrap()
            .success()
    );
    let interrupted = request.join().unwrap().unwrap_err();
    assert_eq!(
        interrupted.pointer("/data/status"),
        Some(&json!("uncertain"))
    );

    let started = Instant::now();
    loop {
        let doctor = controller
            .call(None, "daemon.doctor", json!({}), None)
            .unwrap();
        if doctor.pointer("/workers/0/generation") == Some(&json!(2))
            && doctor.pointer("/workers/0/status") == Some(&json!("idle"))
        {
            break;
        }
        assert!(started.elapsed() < PROCESS_TIMEOUT);
        thread::sleep(Duration::from_millis(50));
    }
    let replay = controller
        .call(
            Some(&agent_id),
            "repl.eval",
            json!({"code": "(do (Thread/sleep 5000) :finished)"}),
            Some("interrupted-mutation"),
        )
        .unwrap_err();
    assert_eq!(replay.pointer("/data/status"), Some(&json!("uncertain")));
    assert!(
        replay
            .get("message")
            .and_then(Value::as_str)
            .unwrap()
            .contains("will not be replayed")
    );

    controller
        .call(
            None,
            "daemon.shutdown",
            json!({}),
            Some("shutdown-uncertain-test"),
        )
        .unwrap();
}

#[test]
fn durable_goal_continues_only_to_its_explicit_budget() {
    let harness = Harness::start_with_config("examples/daemon-goal-mock.edn");
    let mut client = TestClient::connect(&harness.socket, "goal-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-goal-agent"),
        )
        .unwrap();
    let agent_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    let accepted = client
        .call(
            Some(&agent_id),
            "goal.set",
            json!({
                "objective": "finish the bounded goal",
                "max_continuations": 1,
            }),
            Some("set-bounded-goal"),
        )
        .unwrap();
    let goal_id = accepted
        .pointer("/goal/goal_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    let started = Instant::now();
    let goal = loop {
        let goals = client
            .call(Some(&agent_id), "goal.list", json!({}), None)
            .unwrap();
        let goal = goals
            .as_array()
            .unwrap()
            .iter()
            .find(|goal| goal.get("goal_id").and_then(Value::as_str) == Some(&goal_id))
            .unwrap()
            .clone();
        if goal.get("status").and_then(Value::as_str) == Some("budget_exhausted") {
            break goal;
        }
        assert!(started.elapsed() < PROCESS_TIMEOUT);
        thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(goal.get("continuation_count"), Some(&json!(1)));
    let snapshot = client
        .call(Some(&agent_id), "session.snapshot", json!({}), None)
        .unwrap();
    let assistant_messages: Vec<_> = snapshot
        .get("events")
        .and_then(Value::as_array)
        .unwrap()
        .iter()
        .filter(|event| {
            event.pointer("/data/message/role").and_then(Value::as_str) == Some("assistant")
        })
        .collect();
    assert_eq!(assistant_messages.len(), 2);
}

#[test]
fn one_shot_schedule_survives_daemon_restart_without_a_tui() {
    let mut harness = Harness::start_with_config("examples/daemon-goal-mock.edn");
    let mut client = TestClient::connect(&harness.socket, "schedule-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-schedule-agent"),
        )
        .unwrap();
    let agent_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    let scheduled = client
        .call(
            Some(&agent_id),
            "schedule.add",
            json!({"prompt": "run after restart", "delay_ms": 800}),
            Some("add-one-shot"),
        )
        .unwrap();
    let schedule_id = scheduled
        .get("schedule_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    drop(client);
    harness.kill_and_restart_daemon();
    let mut reattached = TestClient::connect(&harness.socket, "schedule-client").unwrap();
    reattached
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    let started = Instant::now();
    loop {
        let schedules = reattached
            .call(Some(&agent_id), "schedule.list", json!({}), None)
            .unwrap();
        let status = schedules
            .as_array()
            .unwrap()
            .iter()
            .find(|schedule| {
                schedule.get("schedule_id").and_then(Value::as_str) == Some(&schedule_id)
            })
            .and_then(|schedule| schedule.get("status"))
            .and_then(Value::as_str);
        if status == Some("completed") {
            break;
        }
        assert!(started.elapsed() < PROCESS_TIMEOUT);
        thread::sleep(Duration::from_millis(50));
    }
    // A one-shot schedule completes when admission is acknowledged. Its async
    // turn may not have persisted the user message when schedule.list returns.
    loop {
        let snapshot = reattached
            .call(Some(&agent_id), "session.snapshot", json!({}), None)
            .unwrap();
        let delivered = snapshot
            .get("events")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter(|event| {
                event
                    .pointer("/data/message/content")
                    .and_then(Value::as_str)
                    == Some("run after restart")
            })
            .count();
        if delivered > 0 {
            assert_eq!(
                delivered, 1,
                "scheduled prompt was delivered more than once"
            );
            break;
        }
        assert!(
            started.elapsed() < PROCESS_TIMEOUT,
            "admitted schedule did not persist its prompt: {snapshot}"
        );
        thread::sleep(Duration::from_millis(50));
    }
    let schedules = reattached
        .call(Some(&agent_id), "schedule.list", json!({}), None)
        .unwrap();
    let delivery_id = schedules
        .as_array()
        .unwrap()
        .iter()
        .find(|schedule| schedule["schedule_id"] == schedule_id)
        .unwrap()["policy"]["last_delivery_id"]
        .as_str()
        .unwrap();
    let database = rusqlite::Connection::open(harness.root.join("s/supervisor.sqlite")).unwrap();
    let count: i64 = database
        .query_row(
            "SELECT COUNT(*) FROM tasks WHERE run_id=?1",
            [delivery_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        count, 1,
        "schedule delivery identity was not preserved through worker admission"
    );
}

#[test]
fn stop_dead_worker_does_not_hydrate_and_releases_uncertain_lease() {
    let harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "stop-dead-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-stop-dead"),
        )
        .unwrap();
    let agent_id = created["agent"]["agent_id"].as_str().unwrap();
    client
        .call(Some(agent_id), "agent.attach", json!({}), None)
        .unwrap();
    let doctor = client.call(None, "daemon.doctor", json!({}), None).unwrap();
    let worker = &doctor["workers"][0];
    let proxy = worker["pid"].as_u64().unwrap() as i32;
    let descriptor_path = harness
        .root
        .join("s/workers")
        .join(format!("{}.json", worker["worker_id"].as_str().unwrap()));
    let mut descriptor: Value =
        serde_json::from_slice(&fs::read(&descriptor_path).unwrap()).unwrap();
    let generation = descriptor["generation"].clone();
    // A stopped worker needs neither a usable model/config nor a new writer.
    // Poison only this temporary descriptor so an accidental hydration fails.
    descriptor["config_path"] = json!(harness.root.join("missing-agent.edn"));
    fs::write(&descriptor_path, serde_json::to_vec(&descriptor).unwrap()).unwrap();
    unsafe {
        assert_eq!(libc::kill(-proxy, libc::SIGKILL), 0);
    }
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    loop {
        let doctor = client.call(None, "daemon.doctor", json!({}), None).unwrap();
        if doctor["workers"][0]["alive"] == false {
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    let database = rusqlite::Connection::open(harness.root.join("s/supervisor.sqlite")).unwrap();
    database
        .execute(
            "INSERT INTO leases(resource_type,resource_key,owner,expires_at_ms,uncertain_request_id) VALUES ('workspace-write',?1,?2,NULL,'stop-dead-unknown')",
            rusqlite::params![created["agent"]["workspace_id"].as_str().unwrap(), agent_id],
        )
        .unwrap();
    client
        .call(Some(agent_id), "agent.stop", json!({}), Some("stop-dead"))
        .unwrap();
    let stopped: Value = serde_json::from_slice(&fs::read(&descriptor_path).unwrap()).unwrap();
    assert_eq!(
        stopped["generation"], generation,
        "stop hydrated a new generation"
    );
    assert_eq!(
        stopped["pid"], descriptor["pid"],
        "stop replaced the old proxy"
    );
    let remaining: i64 = database
        .query_row(
            "SELECT COUNT(*) FROM leases WHERE owner=?1",
            [agent_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining, 0);
    let update = client
        .call(
            None,
            "daemon.update",
            json!({}),
            Some("update-after-stop-dead"),
        )
        .unwrap();
    assert_eq!(update["worker_count"], 0);
    let agents = client.call(None, "agent.list", json!({}), None).unwrap();
    assert_eq!(agents[0]["status"], "stopped");
    assert_ne!(unsafe { libc::kill(-proxy, 0) }, 0);
    // Completed stops remain idempotent after ordinary descriptor cleanup.
    fs::remove_file(&descriptor_path).unwrap();
    client
        .call(
            Some(agent_id),
            "agent.take_control",
            json!({}),
            Some("retake-stopped"),
        )
        .unwrap();
    client
        .call(
            Some(agent_id),
            "agent.stop",
            json!({}),
            Some("stop-dead-again"),
        )
        .unwrap();

    // Losing process identity must not clear an unresolved writer lease.
    database.execute(
        "INSERT INTO leases(resource_type,resource_key,owner,expires_at_ms,uncertain_request_id) VALUES ('workspace-write',?1,?2,NULL,'unknown-without-descriptor')",
        rusqlite::params![created["agent"]["workspace_id"].as_str().unwrap(), agent_id],
    ).unwrap();
    client
        .call(
            Some(agent_id),
            "agent.take_control",
            json!({}),
            Some("retake-unknown"),
        )
        .unwrap();
    let error = client
        .call(
            Some(agent_id),
            "agent.stop",
            json!({}),
            Some("stop-unknown-without-identity"),
        )
        .unwrap_err();
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("cannot verify stopped worker process identity")
    );
    let retained: i64 = database
        .query_row(
            "SELECT COUNT(*) FROM leases WHERE owner=?1",
            [agent_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(retained, 1);
}

#[test]
fn killed_proxy_recovers_without_a_second_writer_or_daemon_restart() {
    assert_proxy_recovery(&[]);
}

#[test]
fn killed_watchdog_proxy_retires_its_separate_child_group_before_replacement() {
    assert_proxy_recovery(&[("QI_AGENT_RUN_WALL_MS", "60000")]);
}

fn assert_proxy_recovery(environment: &[(&str, &str)]) {
    let harness = Harness::start_with_env("examples/tui-mock.edn", environment);
    let mut client = TestClient::connect(&harness.socket, "proxy-crash-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("create-proxy-crash"),
        )
        .unwrap();
    let agent_id = created["agent"]["agent_id"].as_str().unwrap().to_owned();
    client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id":agent_id}),
            None,
        )
        .unwrap();
    let before = client.call(None, "daemon.doctor", json!({}), None).unwrap();
    let proxy = before["workers"][0]["pid"].as_u64().unwrap() as i32;
    let child = before["workers"][0]["child_pid"].as_u64().unwrap() as i32;
    // Keep the old BB writer alive after proxy death; recovery must retire it.
    unsafe {
        assert_eq!(libc::kill(child, libc::SIGSTOP), 0);
        assert_eq!(libc::kill(proxy, libc::SIGKILL), 0);
    }
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    loop {
        let doctor = client.call(None, "daemon.doctor", json!({}), None).unwrap();
        if doctor["workers"][0]["alive"] == false {
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    client
        .call(
            None,
            "daemon.update",
            json!({}),
            Some("recover-proxy-crash"),
        )
        .unwrap();
    let recovered = client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id":agent_id}),
            None,
        )
        .unwrap();
    assert!(recovered["snapshot"]["generation"].as_u64().unwrap() > 1);
    assert_ne!(
        unsafe { libc::kill(child, 0) },
        0,
        "old writer survived replacement"
    );
    let doctor = client.call(None, "daemon.doctor", json!({}), None).unwrap();
    assert_eq!(doctor["workers"].as_array().unwrap().len(), 1);
    assert_eq!(doctor["workers"][0]["alive"], true);
    assert_ne!(doctor["workers"][0]["pid"].as_u64().unwrap(), proxy as u64);
    // A second attach observes the same replacement rather than starting another.
    let again = client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id":agent_id}),
            None,
        )
        .unwrap();
    assert_eq!(
        again["snapshot"]["generation"],
        recovered["snapshot"]["generation"]
    );
    let proxy = doctor["workers"][0]["pid"].as_u64().unwrap() as i32;
    let child = doctor["workers"][0]["child_pid"].as_u64().unwrap() as i32;
    struct GroupCleanup(i32);
    impl Drop for GroupCleanup {
        fn drop(&mut self) {
            unsafe {
                libc::kill(-self.0, libc::SIGKILL);
            }
        }
    }
    let group = if environment.is_empty() { proxy } else { child };
    let _cleanup = GroupCleanup(group);
    let spawned = client.call(Some(&agent_id),"repl.eval",json!({"code":"(.pid (.start (ProcessBuilder. (into-array String [\"/bin/sleep\" \"60\"]))))"}),Some("spawn-orphan-tool")).unwrap();
    let tool_pid = spawned["value"].as_str().unwrap().parse::<i32>().unwrap();
    assert_eq!(unsafe { libc::getpgid(tool_pid) }, group);
    unsafe {
        assert_eq!(libc::kill(proxy, libc::SIGKILL), 0);
        assert_eq!(libc::kill(child, libc::SIGKILL), 0);
    }
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    loop {
        let doctor = client.call(None, "daemon.doctor", json!({}), None).unwrap();
        if doctor["workers"][0]["alive"] == false {
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    // The recorded BB PID is dead, but its tool still occupies the old group.
    assert_eq!(unsafe { libc::kill(tool_pid, 0) }, 0);
    client
        .call(
            None,
            "daemon.update",
            json!({}),
            Some("recover-orphan-tool"),
        )
        .unwrap();
    client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id":agent_id}),
            None,
        )
        .unwrap();
    assert_ne!(
        unsafe { libc::kill(tool_pid, 0) },
        0,
        "orphan tool survived replacement"
    );
    // Explicit stop is also the escape from an unresolved workspace delivery.
    let database = rusqlite::Connection::open(harness.root.join("s/supervisor.sqlite")).unwrap();
    database.execute("INSERT INTO leases(resource_type,resource_key,owner,expires_at_ms,uncertain_request_id) VALUES ('workspace-write',?1,?2,NULL,'unresolved-test')",
        rusqlite::params![created["agent"]["workspace_id"].as_str().unwrap(),agent_id]).unwrap();
    client
        .call(
            Some(&agent_id),
            "agent.stop",
            json!({}),
            Some("stop-uncertain-worker"),
        )
        .unwrap();
    let remaining: i64 = database
        .query_row(
            "SELECT COUNT(*) FROM leases WHERE owner=?1",
            [&agent_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        remaining, 0,
        "explicit stop retained an unresolved lease after killing the whole worker group"
    );
}

#[test]
fn session_archive_rejects_source_target_and_writer_lock_symlinks() {
    use std::os::unix::fs::symlink;
    let harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "archive-link-client").unwrap();
    let outside = harness.workspace().join("outside.jsonl");
    let source = harness.workspace().join("source.jsonl");
    let target = harness.workspace().join("target.jsonl");
    fs::write(&outside, b"original outside history").unwrap();
    symlink(&outside, &source).unwrap();
    assert!(
        client
            .call(
                None,
                "session.archive",
                json!({"session_path":source,"archive_path":target}),
                Some("source-link")
            )
            .is_err()
    );
    assert_eq!(fs::read(&outside).unwrap(), b"original outside history");
    assert!(!target.exists());
    fs::remove_file(&source).unwrap();
    fs::write(&source, b"original session history").unwrap();
    symlink(&outside, &target).unwrap();
    assert!(
        client
            .call(
                None,
                "session.archive",
                json!({"session_path":source,"archive_path":target}),
                Some("target-link")
            )
            .is_err()
    );
    fs::remove_file(&target).unwrap();
    let lock = PathBuf::from(format!("{}.writer.lock", source.display()));
    symlink(&outside, &lock).unwrap();
    assert!(
        client
            .call(
                None,
                "session.archive",
                json!({"session_path":source,"archive_path":target}),
                Some("lock-link")
            )
            .is_err()
    );
    assert_eq!(fs::read(&outside).unwrap(), b"original outside history");
    assert_eq!(fs::read(&source).unwrap(), b"original session history");
    assert!(!target.exists());
}

#[test]
fn session_archive_stops_writer_updates_paths_and_is_retryable_after_restart() {
    let mut harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "archive-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("create-archive"),
        )
        .unwrap();
    let agent_id = created["agent"]["agent_id"].as_str().unwrap().to_owned();
    let source = PathBuf::from(created["agent"]["session_path"].as_str().unwrap());
    let target = harness.workspace().join("archive/sessions/test.jsonl");
    client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id":agent_id}),
            None,
        )
        .unwrap();
    let mut observer = TestClient::connect(&harness.socket, "archive-observer").unwrap();
    let denied = observer
        .call(
            None,
            "session.archive",
            json!({"session_path":source,"archive_path":target}),
            Some("observer-archive"),
        )
        .unwrap_err();
    assert!(denied["message"].as_str().unwrap().contains("observer"));
    assert!(source.exists());
    assert!(!target.exists());
    let socket = harness.socket.clone();
    let in_flight_agent = agent_id.clone();
    let started_marker = harness.workspace().join("archive-run-started");
    let finished_marker = harness.workspace().join("archive-run-finished");
    let code = format!(
        "(do (spit {:?} \"started\") (Thread/sleep 30000) (spit {:?} \"finished\"))",
        started_marker.to_string_lossy(),
        finished_marker.to_string_lossy()
    );
    let in_flight = thread::spawn(move || {
        let mut client = TestClient::connect(&socket, "archive-client").unwrap();
        client.call(
            Some(&in_flight_agent),
            "repl.eval",
            json!({"code":code}),
            Some("archive-running-rpc"),
        )
    });
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    while !started_marker.exists() {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    let before = fs::read(&source).unwrap();
    let archived = client
        .call(
            None,
            "session.archive",
            json!({"session_path":source,"archive_path":target}),
            Some("archive-first"),
        )
        .unwrap();
    assert_eq!(archived["archived"], true);
    if let Ok(result) = in_flight.join().unwrap() {
        assert_eq!(result["ok"], false, "archived evaluation must not succeed");
    }
    assert!(
        !finished_marker.exists(),
        "archived worker continued its in-flight execution"
    );
    assert!(!source.exists());
    assert_eq!(fs::read(&target).unwrap(), before);
    assert!(
        client
            .call(
                Some(&agent_id),
                "agent.attach",
                json!({"agent_id":agent_id}),
                None
            )
            .is_err()
    );
    let status = client.call(None, "daemon.status", json!({}), None).unwrap();
    assert_eq!(status["worker_count"], 0);
    assert_eq!(
        status["agents"][0]["session_path"],
        target.canonicalize().unwrap().to_string_lossy().as_ref()
    );
    assert_eq!(status["agents"][0]["lifecycle"], "archived");
    drop(client);
    harness.kill_and_restart_daemon();
    let mut client = TestClient::connect(&harness.socket, "archive-retry-client").unwrap();
    assert_eq!(
        client
            .call(
                None,
                "session.archive",
                json!({"session_path":source,"archive_path":target}),
                Some("archive-retry")
            )
            .unwrap()["archived"],
        true
    );
    assert!(
        client
            .call(
                None,
                "agent.create",
                json!({"workspace":harness.workspace(),"session_path":source}),
                Some("reopen-old-path")
            )
            .is_err()
    );
    assert!(!source.exists());
    // Offline historical sessions use the same durable operation, without hydrate.
    let historical = harness.workspace().join("historical.jsonl");
    fs::write(&historical, b"{\"type\":\"session/test\"}\n").unwrap();
    let destination = harness
        .workspace()
        .join("archive/sessions/historical.jsonl");
    fs::write(&destination, b"unrelated history").unwrap();
    assert!(
        client
            .call(
                None,
                "session.archive",
                json!({"session_path":historical,"archive_path":destination}),
                Some("archive-conflict")
            )
            .is_err()
    );
    assert_eq!(fs::read(&destination).unwrap(), b"unrelated history");
    assert!(historical.exists());
    fs::remove_file(&destination).unwrap();
    assert_eq!(
        client
            .call(
                None,
                "session.archive",
                json!({"session_path":historical,"archive_path":destination}),
                Some("archive-history")
            )
            .unwrap()["archived"],
        true
    );
    assert!(!historical.exists());
}

#[test]
fn client_eof_detaches_without_denying_pending_approval() {
    let harness = Harness::start_with_config("examples/daemon-approval-mock.edn");
    let mut client = TestClient::connect(&harness.socket, "detaching-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-approval-agent"),
        )
        .unwrap();
    let agent_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    client
        .call(
            Some(&agent_id),
            "turn.submit",
            json!({"message": "request the guarded write"}),
            Some("submit-approval-turn"),
        )
        .unwrap();
    let started = Instant::now();
    loop {
        let pending = client
            .call(Some(&agent_id), "interaction.list", json!({}), None)
            .unwrap();
        if pending.as_array().is_some_and(|items| !items.is_empty()) {
            break;
        }
        assert!(started.elapsed() < PROCESS_TIMEOUT);
        thread::sleep(Duration::from_millis(50));
    }
    drop(client);
    thread::sleep(Duration::from_millis(250));

    let mut replacement = TestClient::connect(&harness.socket, "detaching-client").unwrap();
    replacement
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    let pending = replacement
        .call(Some(&agent_id), "interaction.list", json!({}), None)
        .unwrap();
    let interaction_id = pending
        .as_array()
        .and_then(|items| items.first())
        .and_then(|item| item.get("id"))
        .and_then(Value::as_str)
        .expect("approval disappeared after the final client detached")
        .to_owned();
    replacement
        .call(
            Some(&agent_id),
            "interaction.resolve",
            json!({"id": interaction_id, "decision": "deny"}),
            Some("deny-after-reattach"),
        )
        .unwrap();
    thread::sleep(Duration::from_millis(150));
    assert!(!harness.workspace().join("approval.txt").exists());
}

#[test]
fn canonical_session_path_has_only_one_resident_writer() {
    let harness = Harness::start();
    let session_path = harness.workspace().join("shared.jsonl");
    let mut client = TestClient::connect(&harness.socket, "session-lease-client").unwrap();
    let first = client
        .call(
            None,
            "agent.create",
            json!({
                "workspace": harness.workspace(),
                "session_path": session_path,
            }),
            Some("create-session-owner"),
        )
        .unwrap();
    assert!(first.pointer("/agent/agent_id").is_some());
    let second = client
        .call(
            None,
            "agent.create",
            json!({
                "workspace": harness.workspace(),
                "session_path": session_path,
            }),
            Some("create-session-contender"),
        )
        .unwrap_err();
    assert!(
        second
            .get("message")
            .and_then(Value::as_str)
            .is_some_and(|message| message.contains("UNIQUE") || message.contains("unique"))
    );
    let agents = client.call(None, "agent.list", json!({}), None).unwrap();
    let owners = agents
        .as_array()
        .unwrap()
        .iter()
        .filter(|agent| {
            agent.get("session_path").and_then(Value::as_str)
                == Some(
                    session_path
                        .canonicalize()
                        .unwrap()
                        .to_string_lossy()
                        .as_ref(),
                )
        })
        .count();
    assert_eq!(owners, 1);
}

#[test]
fn machine_restart_recreates_missing_proxy_and_restores_durable_repl_cells() {
    let mut harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "machine-restart-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace": harness.workspace()}),
            Some("create-machine-restart-agent"),
        )
        .unwrap();
    let agent_id = created
        .pointer("/agent/agent_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    client
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    client
        .call(
            Some(&agent_id),
            "repl.eval",
            json!({"code": "(def machine-safe 73)", "replay_safe": true}),
            Some("machine-safe-cell"),
        )
        .unwrap();
    let doctor = client.call(None, "daemon.doctor", json!({}), None).unwrap();
    let proxy_pid = doctor
        .pointer("/workers/0/pid")
        .and_then(Value::as_u64)
        .unwrap();
    let child_pid = doctor
        .pointer("/workers/0/child_pid")
        .and_then(Value::as_u64)
        .unwrap();
    drop(client);
    for pid in [child_pid, proxy_pid] {
        assert!(
            Command::new("kill")
                .args(["-9", &pid.to_string()])
                .status()
                .unwrap()
                .success()
        );
    }
    harness.kill_and_restart_daemon();
    let mut replacement = TestClient::connect(&harness.socket, "machine-restart-client").unwrap();
    let attached = replacement
        .call(
            Some(&agent_id),
            "agent.attach",
            json!({"agent_id": agent_id}),
            None,
        )
        .unwrap();
    assert!(
        attached
            .pointer("/snapshot/generation")
            .and_then(Value::as_u64)
            .is_some_and(|generation| generation > 1)
    );
    let evaluated = replacement
        .call(
            Some(&agent_id),
            "repl.eval",
            json!({"code": "machine-safe", "replay_safe": false}),
            Some("read-machine-safe-cell"),
        )
        .unwrap();
    assert_eq!(evaluated.get("value"), Some(&json!("73")));
}

#[test]
fn long_rpc_can_be_interrupted_on_the_same_connection_and_from_another_connection() {
    let harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "interrupt-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("interrupt-create"),
        )
        .unwrap();
    let id = created["agent"]["agent_id"].as_str().unwrap().to_owned();
    client
        .call(Some(&id), "agent.attach", json!({}), None)
        .unwrap();
    for same_connection in [true, false] {
        let marker = harness
            .workspace()
            .join(format!("started-{same_connection}"));
        let completed = harness
            .workspace()
            .join(format!("completed-{same_connection}"));
        let code = format!(
            "(do (spit {:?} \"started\") (Thread/sleep 4000) (spit {:?} \"finished\"))",
            marker, completed
        );
        let command = json!({"version":1,"type":"command","request_id":format!("eval-{same_connection}"),
            "client_id":"interrupt-client","command_id":format!("eval-{same_connection}"),"agent_id":id,
            "method":"repl.eval","params":{"code":code}});
        serde_json::to_writer(&mut client.writer, &command).unwrap();
        client.writer.write_all(b"\n").unwrap();
        client.writer.flush().unwrap();
        let deadline = Instant::now() + PROCESS_TIMEOUT;
        while !marker.exists() {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
        let started = Instant::now();
        let interrupted = if same_connection {
            client.call(
                Some(&id),
                "repl.interrupt",
                json!({}),
                Some("interrupt-same"),
            )
        } else {
            let mut other = TestClient::connect(&harness.socket, "interrupt-client").unwrap();
            // Discovery must remain available while this worker has a long RPC.
            assert!(other.call(None, "agent.list", json!({}), None).is_ok());
            other.call(
                Some(&id),
                "repl.interrupt",
                json!({}),
                Some("interrupt-other"),
            )
        }
        .unwrap();
        assert_eq!(interrupted["interrupted"], true);
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(!completed.exists());
        assert!(
            client
                .call(
                    Some(&id),
                    "repl.eval",
                    json!({"code":"(+ 1 2)"}),
                    Some(if same_connection {
                        "after-same"
                    } else {
                        "after-other"
                    })
                )
                .is_ok()
        );
    }
}

#[test]
fn stop_interrupts_a_long_rpc_on_its_existing_connection() {
    let harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "stop-rpc-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("stop-create"),
        )
        .unwrap();
    let id = created["agent"]["agent_id"].as_str().unwrap().to_owned();
    client
        .call(Some(&id), "agent.attach", json!({}), None)
        .unwrap();
    let started_marker = harness.workspace().join("stop-started");
    let finished_marker = harness.workspace().join("stop-finished");
    let code = format!(
        "(do (spit {:?} \"started\") (Thread/sleep 4000) (spit {:?} \"finished\"))",
        started_marker, finished_marker
    );
    serde_json::to_writer(
        &mut client.writer,
        &json!({"version":1,"type":"command","request_id":"stop-long-eval",
        "client_id":"stop-rpc-client","command_id":"stop-long-eval","agent_id":id,
        "method":"repl.eval","params":{"code":code}}),
    )
    .unwrap();
    client.writer.write_all(b"\n").unwrap();
    client.writer.flush().unwrap();
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    while !started_marker.exists() {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    let start = Instant::now();
    client
        .call(Some(&id), "agent.stop", json!({}), Some("stop-active-rpc"))
        .unwrap();
    assert!(start.elapsed() < Duration::from_millis(3500));
    assert!(!finished_marker.exists());
    assert!(
        client
            .call(
                Some(&id),
                "repl.eval",
                json!({"code":"(+ 1 2)"}),
                Some("stopped-eval")
            )
            .is_err()
    );
}

#[test]
fn retained_child_repl_interrupt_bypasses_its_long_rpc() {
    let harness = Harness::start_with_config("examples/daemon-subagent-mock.edn");
    let mut client = TestClient::connect(&harness.socket, "child-interrupt-client").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("child-interrupt-create"),
        )
        .unwrap();
    let root = created["agent"]["agent_id"].as_str().unwrap().to_owned();
    client
        .call(Some(&root), "agent.attach", json!({}), None)
        .unwrap();
    client
        .call(
            Some(&root),
            "turn.submit",
            json!({"message":"spawn the child"}),
            Some("spawn-interrupt-child"),
        )
        .unwrap();
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    let child = loop {
        let agents = client.call(None, "agent.list", json!({}), None).unwrap();
        if let Some(child) = agents
            .as_array()
            .unwrap()
            .iter()
            .find(|agent| agent["is_child"] == true)
        {
            break child["agent_id"].as_str().unwrap().to_owned();
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    };
    let marker = harness.workspace().join("child-started");
    let finished = harness.workspace().join("child-finished");
    let code = format!(
        "(do (spit {:?} \"started\") (Thread/sleep 4000) (spit {:?} \"finished\"))",
        marker, finished
    );
    serde_json::to_writer(
        &mut client.writer,
        &json!({"version":1,"type":"command","request_id":"child-long-eval",
        "client_id":"child-interrupt-client","command_id":"child-long-eval","agent_id":child,
        "method":"repl.eval","params":{"code":code}}),
    )
    .unwrap();
    client.writer.write_all(b"\n").unwrap();
    client.writer.flush().unwrap();
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    while !marker.exists() {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    let started = Instant::now();
    let interrupted = client
        .call(
            Some(&child),
            "repl.interrupt",
            json!({}),
            Some("child-interrupt"),
        )
        .unwrap();
    assert_eq!(interrupted["interrupted"], true);
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(!finished.exists());
}

fn worker_info(harness: &Harness, agent: &Value) -> Value {
    let path = harness
        .root
        .join("s/workers")
        .join(format!("{}.json", agent["worker_id"].as_str().unwrap()));
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn stop_test_proxy(worker: &Value) {
    let pid = worker["pid"].as_i64().unwrap() as i32;
    assert!(pid > 1);
    assert_eq!(unsafe { libc::getpgid(pid) }, pid);
    assert_eq!(unsafe { libc::kill(-pid, libc::SIGKILL) }, 0);
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    while unsafe { libc::kill(-pid, 0) } == 0 {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
}

// Hold the actual BB children (not the daemon) during restart. A bounded fallback
// also lets a regression return a measured slow hello instead of hanging cleanup.
fn delay_replacements(harness: &mut Harness) {
    let wrapper = harness.root.join("bb");
    fs::write(
        &wrapper,
        r#"#!/bin/sh
printf '%s\n' "$QI_AGENT_ID" >> "$FIXTURE/starts"
i=0
while [ ! -e "$FIXTURE/release" ] && [ ! -e "$FIXTURE/$QI_AGENT_ID" ] && [ "$i" -lt 80 ]; do
  sleep 0.05
  i=$((i+1))
done
PATH="$ORIGINAL_PATH" exec bb "$@"
"#,
    )
    .unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700)).unwrap();
    let path = std::env::var("PATH").unwrap();
    harness.extra_env.extend([
        ("FIXTURE".into(), harness.root.display().to_string()),
        ("PATH".into(), format!("{}:{path}", harness.root.display())),
        ("ORIGINAL_PATH".into(), path),
    ]);
}

fn p95(times: &mut [Duration]) -> Duration {
    times.sort_unstable();
    times[(times.len() * 95).div_ceil(100) - 1]
}

#[test]
fn progressive_restart_serves_hello_and_attach_with_eight_missing_and_one_slow_proxy() {
    let mut harness = Harness::start_with_env(
        "examples/tui-mock.edn",
        &[
            ("QI_AGENT_MAX_WORKERS", "10"),
            ("QI_AGENT_IDLE_EVICTION_MINUTES", "off"),
        ],
    );
    let mut setup = TestClient::connect(&harness.socket, "restart-setup").unwrap();
    let mut roots = Vec::new();
    for index in 0..10 {
        let created = setup
            .call(
                None,
                "agent.create",
                json!({"workspace":harness.workspace()}),
                Some(&format!("create-{index}")),
            )
            .unwrap();
        let agent = created["agent"].clone();
        if index < 8 {
            stop_test_proxy(&worker_info(&harness, &agent));
        }
        roots.push(agent);
    }
    drop(setup);
    delay_replacements(&mut harness);
    let slow = worker_info(&harness, &roots[8]);
    let slow_pid = slow["pid"].as_i64().unwrap() as i32;
    let healthy = roots[9]["agent_id"].as_str().unwrap();
    assert!(slow_pid > 1);
    assert_eq!(unsafe { libc::kill(slow_pid, libc::SIGSTOP) }, 0);
    let resume = thread::spawn(move || {
        thread::sleep(Duration::from_secs(2));
        assert_eq!(unsafe { libc::kill(slow_pid, libc::SIGCONT) }, 0);
    });
    let started = Instant::now();
    harness.kill_and_restart_daemon();
    let mut hello_times = Vec::new();
    let mut attach_times = Vec::new();
    let mut rss_kib = 0;
    for index in 0..20 {
        let start = Instant::now();
        let mut client = TestClient::connect(&harness.socket, &format!("healthy-{index}")).unwrap();
        client.call(None, "daemon.hello", json!({}), None).unwrap();
        hello_times.push(start.elapsed());
        if index == 0 {
            eprintln!("cold restart to hello {:?}", started.elapsed());
            assert!(
                started.elapsed() < Duration::from_secs(1),
                "hello waited for recovery"
            );
        }
        let start = Instant::now();
        let attached = client
            .call(Some(healthy), "agent.attach", json!({}), None)
            .unwrap();
        attach_times.push(start.elapsed());
        assert_eq!(attached["snapshot"]["generation"], 1);
        assert_eq!(attached["snapshot"]["session_id"], roots[9]["session_id"]);
        if let Ok(output) = Command::new("ps")
            .args(["-o", "rss=", "-p", &harness.child.id().to_string()])
            .output()
            && let Ok(sample) = String::from_utf8_lossy(&output.stdout)
                .trim()
                .parse::<u64>()
        {
            rss_kib = rss_kib.max(sample);
        }
    }
    let hello = p95(&mut hello_times);
    let attach = p95(&mut attach_times);
    eprintln!(
        "n=20 hello p95={hello:?} healthy attach p95={attach:?} daemon max sampled RSS KiB={rss_kib}"
    );
    assert!(hello < Duration::from_secs(1) && attach < Duration::from_secs(1));
    assert!(attach_times.last().unwrap() < &Duration::from_secs(1));
    let starts = || fs::read_to_string(harness.root.join("starts")).unwrap_or_default();
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    while starts().lines().count() < 2 {
        assert!(
            Instant::now() < deadline,
            "missing workers were not recovered in parallel"
        );
        thread::sleep(Duration::from_millis(10));
    }
    let pending = starts();
    assert!(
        pending.lines().count() <= 3,
        "background starts not bounded: {pending}"
    );
    let target = roots[..8]
        .iter()
        .find(|a| !pending.contains(a["agent_id"].as_str().unwrap()))
        .unwrap();
    let id = target["agent_id"].as_str().unwrap();
    fs::write(harness.root.join(id), []).unwrap();
    let now = Instant::now();
    thread::scope(|scope| {
        let socket = &harness.socket;
        let clients: Vec<_> = (0..5)
            .map(|n| {
                scope.spawn(move || {
                    let mut client = TestClient::connect(socket, &format!("join-{n}")).unwrap();
                    client
                        .call(Some(id), "agent.attach", json!({}), None)
                        .unwrap()
                })
            })
            .collect();
        for client in clients {
            let result = client.join().unwrap();
            assert_eq!(result["snapshot"]["generation"], 2);
            assert_eq!(result["snapshot"]["session_id"], target["session_id"]);
        }
    });
    assert!(
        now.elapsed() < Duration::from_secs(3),
        "foreground attach queued behind blocked starts"
    );
    fs::write(harness.root.join("release"), []).unwrap();
    resume.join().unwrap();
    let mut client = TestClient::connect(&harness.socket, "verify-roots").unwrap();
    loop {
        let workers = client.call(None, "daemon.doctor", json!({}), None).unwrap();
        if workers["workers"].as_array().unwrap().len() == 10 {
            break;
        }
        assert!(Instant::now() < deadline, "missing workers after recovery");
        thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(worker_info(&harness, &roots[8])["pid"], slow["pid"]);
    let record = starts();
    for root in &roots[..8] {
        let id = root["agent_id"].as_str().unwrap();
        assert_eq!(
            record.lines().filter(|line| *line == id).count(),
            1,
            "{record}"
        );
        assert_eq!(worker_info(&harness, root)["generation"], 2);
        let lock = fs::File::open(format!(
            "{}.writer.lock",
            root["session_path"].as_str().unwrap()
        ))
        .unwrap();
        assert_eq!(
            fs2::FileExt::try_lock_exclusive(&lock).unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
}

#[test]
fn direct_root_stop_is_conditional_journaled_and_does_not_wake_a_passive_writer() {
    let harness = Harness::start_with_env(
        "examples/tui-mock.edn",
        &[("QI_AGENT_IDLE_EVICTION_MINUTES", "0.001")],
    );
    let mut owner = TestClient::connect(&harness.socket, "owner").unwrap();
    let mut cli = TestClient::connect(&harness.socket, "cli").unwrap();
    let created = owner
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("new"),
        )
        .unwrap();
    let agent = &created["agent"];
    let id = agent["agent_id"].as_str().unwrap();
    assert!(
        cli.call(
            None,
            "agent.stop",
            json!({"agent_id":id,"claim_if_free":true}),
            Some("params-only")
        )
        .is_err()
    );
    assert!(
        cli.call(
            Some(id),
            "agent.stop",
            json!({"agent_id":"different","claim_if_free":true}),
            Some("conflict")
        )
        .is_err()
    );
    let claim = json!({"claim_if_free":true});
    owner
        .call(Some(id), "agent.attach", json!({}), None)
        .unwrap();
    let denied = cli
        .call(Some(id), "agent.stop", claim.clone(), Some("denied"))
        .unwrap_err();
    assert!(denied["message"].as_str().unwrap().contains("observer"));
    owner
        .call(Some(id), "agent.detach", json!({}), None)
        .unwrap();
    thread::sleep(Duration::from_millis(150));
    owner
        .call(None, "daemon.update", json!({}), Some("sweep"))
        .unwrap();
    assert_eq!(
        owner.call(None, "agent.list", json!({}), None).unwrap()[0]["status"],
        "inactive"
    );
    let before = worker_info(&harness, agent);
    assert!(
        cli.call(Some(id), "agent.stop", claim.clone(), None)
            .is_err()
    );
    assert!(
        cli.call(Some(id), "agent.stop", json!({}), Some("plain"))
            .is_err()
    );
    assert!(
        cli.call(
            Some(id),
            "agent.stop",
            json!({"claim_if_free":"yes"}),
            Some("invalid")
        )
        .is_err()
    );
    assert_eq!(
        cli.call(Some(id), "agent.stop", claim.clone(), Some("denied"))
            .unwrap_err(),
        denied
    );
    let stopped = cli
        .call(Some(id), "agent.stop", claim.clone(), Some("stop"))
        .unwrap();
    assert_eq!(
        cli.call(Some(id), "agent.stop", claim, Some("stop"))
            .unwrap(),
        stopped
    );
    assert_eq!(worker_info(&harness, agent), before);
    let listed = owner.call(None, "agent.list", json!({}), None).unwrap();
    assert_eq!(listed[0]["status"], "stopped");
    assert_eq!(listed[0]["controller_client_id"], Value::Null);
    assert!(
        owner
            .call(Some(id), "agent.attach", json!({}), None)
            .is_err()
    );
}

fn restart_with_blocked_worker() -> (Harness, Value) {
    let mut harness = Harness::start_with_env(
        "examples/tui-mock.edn",
        &[
            ("QI_AGENT_MAX_WORKERS", "1"),
            ("QI_AGENT_IDLE_EVICTION_MINUTES", "off"),
        ],
    );
    let mut setup = TestClient::connect(&harness.socket, "setup").unwrap();
    let agent = setup
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("create"),
        )
        .unwrap()["agent"]
        .clone();
    stop_test_proxy(&worker_info(&harness, &agent));
    delay_replacements(&mut harness);
    harness.kill_and_restart_daemon();
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    while !harness.root.join("starts").exists() {
        assert!(Instant::now() < deadline, "automatic recovery didn't start");
        thread::sleep(Duration::from_millis(10));
    }
    (harness, agent)
}

#[test]
fn attach_and_stop_share_inflight_worker_and_enforce_quota() {
    let (harness, agent) = restart_with_blocked_worker();
    let id = agent["agent_id"].as_str().unwrap();
    let mut owner = TestClient::connect(&harness.socket, "controller").unwrap();
    owner
        .call(Some(id), "agent.take_control", json!({}), Some("take"))
        .unwrap();
    let mut observer = TestClient::connect(&harness.socket, "observer").unwrap();
    let full = observer
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("full"),
        )
        .unwrap_err();
    assert!(full["message"].as_str().unwrap().contains("quota"));
    assert_eq!(
        owner.call(None, "daemon.doctor", json!({}), None).unwrap()["workers"],
        json!([])
    );
    thread::scope(|scope| {
        let attach = scope.spawn(|| observer.call(Some(id), "agent.attach", json!({}), None));
        let stop = scope.spawn(|| owner.call(Some(id), "agent.stop", json!({}), Some("stop")));
        thread::sleep(Duration::from_millis(100));
        assert!(
            !stop.is_finished(),
            "stop must not acknowledge a still-starting writer"
        );
        fs::write(harness.root.join("release"), []).unwrap();
        stop.join().unwrap().unwrap();
        if let Ok(snapshot) = attach.join().unwrap() {
            assert_eq!(snapshot["controller"], false);
            assert_eq!(snapshot["snapshot"]["generation"], 2);
        }
    });
    assert_eq!(
        fs::read_to_string(harness.root.join("starts"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    assert_eq!(worker_info(&harness, &agent)["generation"], 2);
    assert_eq!(
        owner.call(None, "agent.list", json!({}), None).unwrap()[0]["status"],
        "stopped"
    );
    assert!(
        owner
            .call(Some(id), "agent.attach", json!({}), None)
            .is_err()
    );
    let lock = fs::File::open(format!(
        "{}.writer.lock",
        agent["session_path"].as_str().unwrap()
    ))
    .unwrap();
    fs2::FileExt::try_lock_exclusive(&lock).unwrap();
}

#[test]
fn preserving_shutdown_drains_recovery_before_receipting() {
    let (mut harness, agent) = restart_with_blocked_worker();
    let mut client = TestClient::connect(&harness.socket, "close").unwrap();
    let response = client
        .call(
            None,
            "daemon.shutdown",
            json!({"preserve_sessions":true}),
            Some("close"),
        )
        .unwrap();
    let receipt = PathBuf::from(response["receipt_path"].as_str().unwrap());
    thread::sleep(Duration::from_millis(150));
    assert!(!receipt.exists(), "success cannot precede cleanup");
    fs::write(harness.root.join("release"), []).unwrap();
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    loop {
        if let Some(status) = harness.child.try_wait().unwrap() {
            assert!(status.success());
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    let result: Value = serde_json::from_slice(&fs::read(receipt).unwrap()).unwrap();
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(worker_info(&harness, &agent)["status"], "stopped");
    let database = rusqlite::Connection::open(harness.root.join("s/supervisor.sqlite")).unwrap();
    let status: String = database
        .query_row(
            "SELECT status FROM agents WHERE agent_id=?1",
            [agent["agent_id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(status, "inactive");
}

#[test]
fn recovery_rejects_an_unrelated_descriptor_without_releasing_the_lease() {
    let mut harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "identity").unwrap();
    let created = client
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("create"),
        )
        .unwrap();
    let agent = &created["agent"];
    let id = agent["agent_id"].as_str().unwrap();
    let mut descriptor = worker_info(&harness, agent);
    stop_test_proxy(&descriptor);
    harness.child.kill().unwrap();
    harness.child.wait().unwrap();
    let path = harness
        .root
        .join("s/workers")
        .join(format!("{}.json", agent["worker_id"].as_str().unwrap()));
    let original = fs::read(&path).unwrap();
    descriptor["agent_id"] = json!("another-root");
    fs::write(&path, serde_json::to_vec(&descriptor).unwrap()).unwrap();
    let database = rusqlite::Connection::open(harness.root.join("s/supervisor.sqlite")).unwrap();
    database.execute(
        "INSERT INTO leases(resource_type,resource_key,owner,expires_at_ms,uncertain_request_id) VALUES ('workspace-write',?1,?2,NULL,'unknown-writer')",
        rusqlite::params![agent["workspace_id"].as_str().unwrap(), id],
    ).unwrap();
    harness.restart_daemon();
    let mut client = TestClient::connect(&harness.socket, "verify-identity").unwrap();
    let error = client
        .call(Some(id), "agent.attach", json!({}), None)
        .unwrap_err();
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("descriptor does not match")
    );
    assert_eq!(worker_info(&harness, agent), descriptor);
    let owner: String = database
        .query_row(
            "SELECT owner FROM leases WHERE uncertain_request_id='unknown-writer'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owner, id);
    fs::write(path, original).unwrap();
    let attached = client
        .call(Some(id), "agent.attach", json!({}), None)
        .unwrap();
    assert_eq!(attached["snapshot"]["generation"], 2);
}

fn writer_held(agent: &Value) -> bool {
    let file = fs::File::open(format!(
        "{}.writer.lock",
        agent["session_path"].as_str().unwrap()
    ))
    .unwrap();
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => false,
        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => true,
        Err(error) => panic!("cannot inspect writer lease: {error}"),
    }
}

struct PausedProxy(i32);

impl Drop for PausedProxy {
    fn drop(&mut self) {
        unsafe {
            libc::kill(self.0, libc::SIGCONT);
        }
    }
}

#[test]
fn slow_stop_keeps_writer_visible_and_reserved_through_timeout_and_restart() {
    let mut harness = Harness::start_with_env(
        "examples/tui-mock.edn",
        &[
            ("QI_AGENT_MAX_WORKERS", "1"),
            ("QI_AGENT_IDLE_EVICTION_MINUTES", "off"),
        ],
    );
    let mut setup = TestClient::connect(&harness.socket, "setup").unwrap();
    let agent = setup
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace(), "include_snapshot":false}),
            Some("one"),
        )
        .unwrap()["agent"]
        .clone();
    let id = agent["agent_id"].as_str().unwrap();
    let descriptor = worker_info(&harness, &agent);
    let pid = descriptor["pid"].as_i64().unwrap() as i32;
    assert!(pid > 1);
    assert_eq!(unsafe { libc::getpgid(pid) }, pid);
    drop(setup);
    harness.child.kill().unwrap();
    harness.child.wait().unwrap();
    assert_eq!(unsafe { libc::kill(pid, libc::SIGSTOP) }, 0);
    let paused = PausedProxy(pid);
    let db = rusqlite::Connection::open(harness.root.join("s/supervisor.sqlite")).unwrap();
    db.execute("INSERT INTO leases(resource_type,resource_key,owner,expires_at_ms,uncertain_request_id) VALUES ('workspace-write',?1,?2,NULL,'unresolved')",
        rusqlite::params![agent["workspace_id"].as_str().unwrap(),id]).unwrap();
    let leases = || {
        db.query_row("SELECT COUNT(*) FROM leases WHERE owner=?1", [id], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
    };
    harness.restart_daemon();
    let mut owner = TestClient::connect(&harness.socket, "ctrl").unwrap();
    owner
        .call(Some(id), "agent.take_control", json!({}), Some("take"))
        .unwrap();
    let mut inspect = TestClient::connect(&harness.socket, "inspect").unwrap();
    // Leave the proxy paused through both the adoption and stop authentication
    // timeouts. Inspect the same agent.list field used by candidateWriters.
    let (during, error) = thread::scope(|scope| {
        let stop = scope.spawn(|| owner.call(Some(id), "agent.stop", json!({}), Some("slow-stop")));
        let deadline = Instant::now() + PROCESS_TIMEOUT;
        loop {
            let state: String = db
                .query_row("SELECT status FROM agents WHERE agent_id=?1", [id], |row| {
                    row.get(0)
                })
                .unwrap();
            if matches!(state.as_str(), "stopping" | "stopped") {
                break;
            }
            assert!(Instant::now() < deadline && !stop.is_finished());
            thread::sleep(Duration::from_millis(15));
        }
        let during = inspect.call(None, "agent.list", json!({}), None).unwrap();
        assert!(!stop.is_finished() && writer_held(&agent));
        (during, stop.join().unwrap().unwrap_err())
    });
    assert_eq!(
        during[0]["residency"], "resident",
        "writer still holds the file"
    );
    assert_eq!(error["data"]["status"], "uncertain");
    let journal = owner
        .call(
            None,
            "command.status",
            json!({"command_id":"slow-stop"}),
            None,
        )
        .unwrap();
    assert_eq!(journal["status"], "pending");
    for restart in [false, true] {
        if restart {
            harness.kill_and_restart_daemon();
            inspect = TestClient::connect(&harness.socket, "inspect-restart").unwrap();
        }
        let listed = inspect.call(None, "agent.list", json!({}), None).unwrap();
        assert_eq!(listed[0]["status"], "stopping");
        assert_eq!(listed[0]["residency"], "resident");
        assert_ne!(listed[0]["lifecycle"], "archived");
        assert_eq!(listed[0]["controller_client_id"], "ctrl");
        assert_eq!(worker_info(&harness, &agent), descriptor);
        assert_eq!(leases(), 1);
        assert_eq!(unsafe { libc::kill(pid, 0) }, 0);
        assert!(writer_held(&agent));
        assert!(
            inspect
                .call(Some(id), "agent.attach", json!({}), None)
                .is_err()
        );
        let denied = inspect
            .call(
                None,
                "agent.create",
                json!({"workspace":harness.workspace()}),
                Some(if restart { "after" } else { "before" }),
            )
            .unwrap_err();
        assert!(denied["message"].as_str().unwrap().contains("quota"));
    }
    drop(paused);
    inspect
        .call(None, "daemon.update", json!({}), Some("reconcile"))
        .unwrap();
    assert!(!writer_held(&agent));
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
    assert_eq!(
        worker_info(&harness, &agent)["generation"],
        descriptor["generation"]
    );
    assert_eq!(leases(), 0);
    let listed = inspect.call(None, "agent.list", json!({}), None).unwrap();
    assert_eq!(listed[0]["status"], "stopped");
    assert_eq!(listed[0]["lifecycle"], "archived");
    assert!(listed[0]["controller_client_id"].is_null());
    assert!(
        inspect
            .call(Some(id), "agent.attach", json!({}), None)
            .is_err()
    );
}

#[test]
fn lowered_quota_adopts_two_but_cannot_replace_one_while_the_other_is_live() {
    let mut harness = Harness::start_with_env(
        "examples/tui-mock.edn",
        &[
            ("QI_AGENT_MAX_WORKERS", "2"),
            ("QI_AGENT_IDLE_EVICTION_MINUTES", "off"),
        ],
    );
    let mut setup = TestClient::connect(&harness.socket, "setup").unwrap();
    let create = json!({"workspace":harness.workspace(),"include_snapshot":false});
    let one = setup
        .call(None, "agent.create", create.clone(), Some("one"))
        .unwrap()["agent"]
        .clone();
    let two = setup
        .call(None, "agent.create", create.clone(), Some("two"))
        .unwrap()["agent"]
        .clone();
    let first = worker_info(&harness, &one);
    let second = worker_info(&harness, &two);
    harness
        .extra_env
        .iter_mut()
        .find(|(k, _)| k == "QI_AGENT_MAX_WORKERS")
        .unwrap()
        .1 = "1".into();
    harness.kill_and_restart_daemon();
    let mut client = TestClient::connect(&harness.socket, "lowered").unwrap();
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    loop {
        let workers = client.call(None, "daemon.doctor", json!({}), None).unwrap();
        if workers["workers"].as_array().unwrap().len() == 2 {
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(15));
    }
    assert_eq!(worker_info(&harness, &one)["pid"], first["pid"]);
    assert_eq!(worker_info(&harness, &two)["pid"], second["pid"]);
    stop_test_proxy(&first);
    while !client.call(None, "daemon.doctor", json!({}), None).unwrap()["workers"]
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w["alive"] == false)
    {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(15));
    }
    let denied = client
        .call(None, "agent.create", create.clone(), Some("full"))
        .unwrap_err();
    assert!(denied["message"].as_str().unwrap().contains("quota"));
    let denied = client.call(one["agent_id"].as_str(), "agent.attach", json!({}), None);
    assert!(
        denied.is_err(),
        "dead reservation allowed a second writer above quota"
    );
    assert!(
        denied.unwrap_err()["message"]
            .as_str()
            .unwrap()
            .contains("quota")
    );
    assert_eq!(
        worker_info(&harness, &one)["generation"],
        first["generation"]
    );
    assert!(!writer_held(&one) && writer_held(&two));
    let status = client.call(None, "daemon.status", json!({}), None).unwrap();
    assert_eq!(status["worker_quota"], 1);
    assert_eq!(status["worker_count"], 1);
    client
        .call(
            two["agent_id"].as_str(),
            "agent.stop",
            json!({"claim_if_free":true}),
            Some("retire"),
        )
        .unwrap();
    let third = client
        .call(None, "agent.create", create, Some("free"))
        .unwrap();
    assert!(writer_held(&third["agent"]));
    assert!(!writer_held(&one) && !writer_held(&two));
}

#[test]
fn legacy_early_stop_stays_reserved_until_both_process_and_writer_are_gone() {
    let mut harness = Harness::start_with_env(
        "examples/tui-mock.edn",
        &[
            ("QI_AGENT_MAX_WORKERS", "1"),
            ("QI_AGENT_IDLE_EVICTION_MINUTES", "off"),
        ],
    );
    let mut setup = TestClient::connect(&harness.socket, "setup").unwrap();
    let create = json!({"workspace":harness.workspace(),"include_snapshot":false});
    let agent = setup
        .call(None, "agent.create", create.clone(), Some("one"))
        .unwrap()["agent"]
        .clone();
    let id = agent["agent_id"].as_str().unwrap();
    let identity = worker_info(&harness, &agent);
    drop(setup);
    harness.child.kill().unwrap();
    harness.child.wait().unwrap();
    // The previous implementation durably published this combination even
    // when authentication failed. No evidence of RPC dispatch survived.
    let db = rusqlite::Connection::open(harness.root.join("s/supervisor.sqlite")).unwrap();
    db.execute("UPDATE agents SET status='stopped', lifecycle='archived', inactive_reason='explicit-stop', controller_client_id='owner' WHERE agent_id=?1", [id]).unwrap();
    db.execute("INSERT INTO leases(resource_type,resource_key,owner,expires_at_ms) VALUES ('workspace-write',?1,?2,1)",
        rusqlite::params![agent["workspace_id"].as_str().unwrap(), id]).unwrap();
    harness.restart_daemon();
    let mut client = TestClient::connect(&harness.socket, "inspect").unwrap();
    let listed = client.call(None, "agent.list", json!({}), None).unwrap();
    assert_eq!(listed[0]["residency"], "resident");
    assert_eq!(listed[0]["controller_client_id"], "owner");
    assert!(writer_held(&agent));
    assert!(
        client
            .call(None, "agent.create", create.clone(), Some("live"))
            .is_err()
    );
    // Swap the lock owner with the daemon down so observation cannot fall
    // into the gap between process death and the injected lock holder.
    harness.child.kill().unwrap();
    harness.child.wait().unwrap();
    stop_test_proxy(&identity);
    let lock = fs::File::open(format!(
        "{}.writer.lock",
        agent["session_path"].as_str().unwrap()
    ))
    .unwrap();
    fs2::FileExt::lock_exclusive(&lock).unwrap();
    harness.restart_daemon();
    let mut client = TestClient::connect(&harness.socket, "inspect-lock").unwrap();
    let update = client
        .call(None, "daemon.update", json!({}), Some("locked"))
        .unwrap();
    assert_eq!(update["worker_count"], 1);
    assert_eq!(
        client.call(None, "agent.list", json!({}), None).unwrap()[0]["status"],
        "stopping"
    );
    assert!(
        client
            .call(None, "agent.create", create, Some("locked-out"))
            .is_err()
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM leases WHERE owner=?1 AND expires_at_ms IS NULL",
            [id],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    drop(lock);
    assert_eq!(
        client
            .call(None, "daemon.update", json!({}), Some("released"))
            .unwrap()["worker_count"],
        0
    );
    assert_eq!(
        client.call(None, "agent.list", json!({}), None).unwrap()[0]["status"],
        "stopped"
    );
    assert_eq!(
        worker_info(&harness, &agent)["generation"],
        identity["generation"]
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM leases WHERE owner=?1", [id], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        0
    );
}

fn preserved_cold_root() -> (Harness, Value) {
    let mut harness = Harness::start_with_env(
        "examples/tui-mock.edn",
        &[
            ("QI_AGENT_MAX_WORKERS", "1"),
            ("QI_AGENT_IDLE_EVICTION_MINUTES", "off"),
        ],
    );
    let mut setup = TestClient::connect(&harness.socket, "cold-setup").unwrap();
    let agent = setup
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace(),"include_snapshot":false}),
            Some("one"),
        )
        .unwrap()["agent"]
        .clone();
    let accepted = setup
        .call(
            None,
            "daemon.shutdown",
            json!({"preserve_sessions":true}),
            Some("preserve"),
        )
        .unwrap();
    drop(setup);
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    while harness.child.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    let receipt: Value =
        serde_json::from_slice(&fs::read(accepted["receipt_path"].as_str().unwrap()).unwrap())
            .unwrap();
    assert_eq!(receipt["shutdown_id"], accepted["shutdown_id"]);
    assert_eq!(receipt["ok"], true);
    assert!(!writer_held(&agent));
    (harness, agent)
}

fn queue_read(client: &mut TestClient, agent: &Value, method: &str, request_id: &str) {
    let request = json!({
        "version":1,"type":"command","request_id":request_id,
        "agent_id":agent["agent_id"],"client_id":client.client_id,
        "method":method,"params":{}
    });
    serde_json::to_writer(&mut client.writer, &request).unwrap();
    client.writer.write_all(b"\n").unwrap();
}

#[test]
fn cold_attach_crash_keeps_the_writer_visible_and_adopts_without_replacement() {
    let (mut harness, agent) = preserved_cold_root();
    let db = rusqlite::Connection::open(harness.root.join("s/supervisor.sqlite")).unwrap();
    let status = || {
        db.query_row("SELECT status FROM agents", [], |row| {
            row.get::<_, String>(0)
        })
        .unwrap()
    };
    assert_eq!(status(), "inactive");
    delay_replacements(&mut harness);
    harness.restart_daemon();
    let mut attaching = TestClient::connect(&harness.socket, "cold-attach").unwrap();
    queue_read(&mut attaching, &agent, "agent.attach", "cold");
    attaching.writer.flush().unwrap();
    let deadline = Instant::now() + PROCESS_TIMEOUT;
    while !harness.root.join("starts").exists()
        || !writer_held(&agent)
        || worker_info(&harness, &agent)["status"] != "running"
    {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    let identity = worker_info(&harness, &agent);
    let mut during = TestClient::connect(&harness.socket, "during").unwrap();
    let mid = during.call(None, "daemon.status", json!({}), None).unwrap();
    let pending = status();
    assert!(writer_held(&agent));
    harness.child.kill().unwrap();
    harness.child.wait().unwrap();
    fs::write(harness.root.join("release"), []).unwrap();
    let mut lost = String::new();
    assert_eq!(attaching.reader.read_line(&mut lost).unwrap(), 0);
    harness.restart_daemon();
    let mut client = TestClient::connect(&harness.socket, "after").unwrap();
    client
        .call(None, "daemon.update", json!({}), Some("update"))
        .unwrap();
    let after = client.call(None, "daemon.status", json!({}), None).unwrap();
    let second = client.call(
        None,
        "agent.create",
        json!({"workspace":harness.workspace(),"include_snapshot":false}),
        Some("second"),
    );
    assert_eq!(mid["worker_count"], 1);
    assert_eq!(mid["agents"][0]["residency"], "resident");
    assert_eq!(pending, "recovering");
    assert_eq!(after["worker_count"], 1);
    assert_eq!(after["agents"][0]["residency"], "resident");
    assert!(
        second.unwrap_err()["message"]
            .as_str()
            .unwrap()
            .contains("quota")
    );
    let attached = client
        .call(agent["agent_id"].as_str(), "agent.attach", json!({}), None)
        .unwrap();
    assert_eq!(attached["snapshot"]["generation"], 2);
    assert_eq!(worker_info(&harness, &agent)["pid"], identity["pid"]);
    assert!(writer_held(&agent));

    // Upgrade from the previous daemon, which did not write cold intent.
    harness.child.kill().unwrap();
    harness.child.wait().unwrap();
    db.execute("UPDATE agents SET status='inactive'", [])
        .unwrap();
    harness.restart_daemon();
    let mut upgraded = TestClient::connect(&harness.socket, "upgrade").unwrap();
    let update = upgraded
        .call(None, "daemon.update", json!({}), Some("upgrade"))
        .unwrap();
    assert_eq!(update["worker_count"], 1);
    let doctor = upgraded
        .call(None, "daemon.doctor", json!({}), None)
        .unwrap();
    assert_eq!(doctor["workers"][0]["pid"], identity["pid"]);
    assert_eq!(
        upgraded.call(None, "agent.list", json!({}), None).unwrap()[0]["residency"],
        "resident"
    );
    assert_eq!(
        fs::read_to_string(harness.root.join("starts"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

#[test]
fn cold_legacy_inactive_writer_reserves_capacity_without_waking_a_sleeping_root() {
    let (mut harness, agent) = preserved_cold_root();
    let lock = fs::File::open(format!(
        "{}.writer.lock",
        agent["session_path"].as_str().unwrap()
    ))
    .unwrap();
    fs2::FileExt::try_lock_exclusive(&lock).unwrap();
    let before = worker_info(&harness, &agent);
    harness.restart_daemon();
    let mut client = TestClient::connect(&harness.socket, "observer").unwrap();
    let mid = client.call(None, "daemon.status", json!({}), None).unwrap();
    assert_eq!(mid["worker_count"], 1);
    assert_eq!(mid["agents"][0]["residency"], "resident");
    assert!(
        client
            .call(agent["agent_id"].as_str(), "agent.attach", json!({}), None)
            .is_err()
    );
    let response = client.call(
        None,
        "agent.create",
        json!({"workspace":harness.workspace()}),
        Some("second"),
    );
    assert!(
        response.unwrap_err()["message"]
            .as_str()
            .unwrap()
            .contains("quota")
    );
    assert_eq!(worker_info(&harness, &agent), before);
    drop(lock);
    let update = client
        .call(None, "daemon.update", json!({}), Some("update"))
        .unwrap();
    assert_eq!(update["worker_count"], 0);
    assert_eq!(
        client.call(None, "agent.list", json!({}), None).unwrap()[0]["residency"],
        "inactive"
    );
    assert_eq!(worker_info(&harness, &agent), before);
    assert!(!writer_held(&agent));
}

#[test]
fn snapshot_begin_identifies_the_original_rpc_when_two_snapshots_are_pending() {
    let harness = Harness::start();
    let mut client = TestClient::connect(&harness.socket, "snapshot-owner").unwrap();
    let agent = client
        .call(
            None,
            "agent.create",
            json!({"workspace":harness.workspace()}),
            Some("one"),
        )
        .unwrap()["agent"]
        .clone();
    let id = agent["agent_id"].as_str();
    client.call(id, "agent.attach", json!({}), None).unwrap();
    client
        .call(
            id,
            "state.put",
            json!({"key":"payload","value":"x".repeat(300_000)}),
            Some("seed"),
        )
        .unwrap();
    // Queue both requests before reading any frames. Discard the first final
    // response, as a host recovering capacity on timeout cannot use it.
    for (method, request_id) in [
        ("session.snapshot", "lost"),
        ("session.snapshot", "held"),
        ("agent.attach", "nested"),
    ] {
        queue_read(&mut client, &agent, method, request_id);
    }
    client.writer.flush().unwrap();
    let mut transfers = std::collections::HashMap::new();
    let mut completed = Vec::new();
    loop {
        let mut line = String::new();
        assert_ne!(client.reader.read_line(&mut line).unwrap(), 0);
        let frame: Value = serde_json::from_str(&line).unwrap();
        match frame["type"].as_str() {
            Some("snapshot.begin") => {
                let transfer = frame["transfer_id"].as_str().unwrap().to_owned();
                assert!(frame["chunks"].as_u64().unwrap() > 1);
                assert!(
                    transfers
                        .insert(transfer, frame["request_id"].clone())
                        .is_none()
                );
            }
            Some("response") if frame["id"] == "lost" => {
                assert_eq!(transfers.values().next(), Some(&json!("lost")));
            }
            Some("response") => {
                assert_eq!(frame["ok"], true, "{frame}");
                let transfer = frame["result"]["snapshot_transfer_id"].as_str().unwrap();
                assert_eq!(transfers[transfer], frame["id"]);
                completed.push(frame["id"].clone());
                if frame["id"] == "nested" {
                    break;
                }
            }
            _ => {}
        }
    }
    assert_eq!(completed, [json!("held"), json!("nested")]);
    assert_eq!(transfers.len(), 3);
}
