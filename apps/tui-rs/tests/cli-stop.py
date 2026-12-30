"""Joint smoke test: python3 tests/cli-stop.py PATH_TO_CLI PATH_TO_DAEMON.

The two builds can come from separate worktrees. The daemon must support
controller-checked direct root stops. Uses only isolated local mock workers.
"""

from contextlib import closing
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid


REPO = Path(__file__).resolve().parents[3]


def wait_until(condition):
    deadline = time.monotonic() + 15
    while not condition():
        if time.monotonic() >= deadline:
            raise TimeoutError("daemon fixture did not reach the expected state")
        time.sleep(0.025)


def check(cli, daemon, root, scenario):
    real_bb = shutil.which("bb")
    if not real_bb:
        raise RuntimeError("bb is required")
    starts = root / "starts"
    starts.touch()
    # Observe even short-lived launches that process sampling could miss.
    wrapper = root / "bb"
    wrapper.write_text('#!/bin/sh\necho "$PPID $$" >> "$STARTS"\nexec "$REAL_BB" "$@"\n')
    wrapper.chmod(0o700)
    env = {
        "PATH": str(root) + os.pathsep + os.environ["PATH"],
        "REAL_BB": real_bb,
        "STARTS": str(starts),
        "HOME": str(root),
        "QI_AGENT_HOME": str(root / "home"),
        "QI_AGENT_RUNTIME_DIR": str(root / "r"),
        "QI_AGENT_STATE_DIR": str(root / "s"),
        "QI_AGENT_IDLE_EVICTION_MINUTES": "0.001",
    }
    profile = "daemon-subagent-mock.edn" if scenario == "child" else "tui-mock.edn"
    command = [daemon, "daemon", "serve", "--repository-root", REPO,
               "--config", REPO / "examples" / profile]
    endpoint = root / "r/daemon.sock"
    database = root / "s/supervisor.sqlite"
    with subprocess.Popen(command, env=env, cwd=root) as server, socket.socket(socket.AF_UNIX) as channel:
        try:
            wait_until(lambda: endpoint.exists() or server.poll() is not None)
            channel.settimeout(30)
            channel.connect(str(endpoint))
            with channel.makefile("rb") as stream, closing(sqlite3.connect(database)) as db:
                def stop_cli(target, *, child_attached=False):
                    last = db.execute("SELECT coalesce(max(rowid), 0) FROM commands").fetchone()[0]
                    result = subprocess.run([cli, "stop", target], cwd=root, env=env,
                                            capture_output=True, text=True, timeout=40)
                    # Verify the real daemon received a targeted claim, even on rejection.
                    stops = db.execute(
                        "SELECT agent_id,command_id,params_json FROM commands "
                        "WHERE rowid > ? AND method='agent.stop' ORDER BY rowid", (last,)
                    ).fetchall()
                    assert len(stops) == (2 if child_attached else 1), stops
                    assert all(agent == target and key for agent, key, _ in stops), stops
                    claim = json.loads(stops[0][2])
                    assert set(claim) == {"claim_if_free"} and claim["claim_if_free"] is True, claim
                    if child_attached:
                        assert stops[1][1] != stops[0][1] and json.loads(stops[1][2]) == {}, stops
                    return result

                def rpc(method, agent_id=None, **params):
                    key = str(uuid.uuid4())
                    request = dict(version=1, type="command", client_id="fixture",
                                   command_id=key, request_id=key, agent_id=agent_id, method=method, params=params)
                    channel.sendall((json.dumps(request) + "\n").encode())
                    for line in stream:
                        message = json.loads(line)
                        if message.get("id") == key:
                            if not message["ok"]:
                                raise RuntimeError(message["error"])
                            return message["result"]
                    raise EOFError(method)

                agent = rpc("agent.create", workspace=str(root))["agent"]
                agent_id = agent["agent_id"]
                if scenario == "child":
                    rpc("agent.attach", agent_id)
                    rpc("turn.submit", agent_id, message="spawn the child")

                    def completed_children():
                        return [a for a in rpc("agent.list")
                                if a.get("is_child") and a["status"] == "completed"]

                    wait_until(completed_children)
                    child_id = completed_children()[0]["agent_id"]
                    assert stop_cli(child_id).returncode != 0
                    assert completed_children()
                    rpc("agent.detach", agent_id)
                    result = stop_cli(child_id, child_attached=True)
                    assert result.returncode == 0, result.stderr
                    assert json.loads(result.stdout)["agent_id"] == child_id
                    status = rpc("daemon.status")
                    agents = {a["agent_id"]: a for a in status["agents"]}
                    assert agents[child_id]["status"] == "stopped"
                    assert agents[agent_id]["residency"] == "resident"
                    assert rpc("agent.attach", agent_id)["controller"]
                    print("child stop rejected while owned, then stopped only child", flush=True)
                    return

                descriptor = root / "s/workers" / (agent["worker_id"] + ".json")
                if scenario in ("idle", "missing-config"):
                    time.sleep(0.2)
                    sweep = rpc("daemon.update")["idle_sweep"]
                    assert any(entry.get("evicted") for entry in sweep), sweep
                before = json.loads(descriptor.read_text())
                if scenario == "live":
                    assert rpc("daemon.doctor")["workers"][0]["alive"]
                    assert db.execute("SELECT controller_client_id FROM agents WHERE agent_id=?",
                                      (agent_id,)).fetchone() == (None,)
                elif scenario == "missing-config":
                    descriptor.write_text(json.dumps(dict(before, config_path=str(root / "absent.edn"))))
                elif scenario == "crashed":
                    pid = before["pid"]
                    # Only kill the dedicated process group of this fixture.
                    if before["agent_id"] != agent_id or pid <= 1 or os.getpgid(pid) != pid:
                        raise RuntimeError("unexpected fixture process group")
                    os.killpg(pid, signal.SIGKILL)
                    wait_until(lambda: not rpc("daemon.doctor")["workers"][0]["alive"])
                elif scenario == "observer":
                    attached = rpc("agent.attach", agent_id=agent_id)
                    assert attached["controller"]

                db.execute("INSERT INTO leases(resource_type,resource_key,owner,uncertain_request_id)"
                           " VALUES ('workspace-write',?,?,'cli-stop-test')", (agent["workspace_id"], agent_id))
                db.commit()
                original_starts = starts.read_text().splitlines()
                assert original_starts
                stop = stop_cli(agent_id)
                after = json.loads(descriptor.read_text())
                launches = len(starts.read_text().splitlines()) - len(original_starts)
                status, controller = db.execute(
                    "SELECT status,controller_client_id FROM agents WHERE agent_id=?", (agent_id,)
                ).fetchone()
                leases = db.execute("SELECT count(*) FROM leases WHERE owner=?", (agent_id,)).fetchone()[0]
                print(scenario, "new workers", launches, "generation", before["generation"],
                      after["generation"], "leases", leases, "status", status, flush=True)
                assert launches == 0
                assert after["generation"] == before["generation"]
                if scenario == "observer":
                    assert stop.returncode != 0 and controller == "fixture" and leases == 1
                    assert status != "stopped" and rpc("daemon.doctor")["workers"][0]["alive"]
                else:
                    assert stop.returncode == 0, stop.stderr
                    assert status == "stopped" and controller is None and leases == 0
                    assert rpc("daemon.status")["worker_count"] == 0
                    with open(before["session_path"] + ".writer.lock", "r+b") as lock:
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            if server.poll() is None:
                try:
                    subprocess.run([daemon, "shutdown"], cwd=root, env=env, timeout=10,
                                   check=True, stdout=subprocess.DEVNULL)
                    server.wait(timeout=15)
                finally:
                    if server.poll() is None:
                        server.kill()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("test assertions must be enabled")
    cli_path, daemon_path = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
    for case in ("live", "idle", "crashed", "missing-config", "observer", "child"):
        with tempfile.TemporaryDirectory(prefix="qi-stop-", dir="/tmp") as directory:
            check(cli_path, daemon_path, Path(directory).resolve(), case)
