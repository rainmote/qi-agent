import assert from "node:assert/strict";
import test from "node:test";
import { backgroundJobs } from "./BackgroundJobs";

const event = (type: string, data: Record<string, unknown>) => ({ type, id: type, data, seq: 1, at: "" });
const job = { "session-id": "A", "job-id": "123456789", command: "secret", "source-call-id": "source" };
const events = [
  event("tool/call", { name: "bash", arguments: { command: "foreground" } }),
  event("job/completed", { ...job, status: "cancelled" }),
  event("job/started", job),
  event("job/completed", { ...job, status: "cancelled" }),
  event("tool/call", { name: "bash", "call-id": "source", arguments: { description: " Build  project " } }),
  event("job/completed", { ...job, "source-call-id": null, "job-id": "abcdefghij", status: "completed" }),
];
test("only session jobs survive replay, late calls and duplicate receipts", () => {
  const rows = backgroundJobs("A", { events }, false);
  assert.deepEqual(rows.map(row => [row.description, row.status]), [["abcdefgh", "completed"], ["Build project", "cancelled"]]);
  assert.deepEqual(backgroundJobs("B", { events }, true), []);
  assert.doesNotMatch(JSON.stringify(rows), /secret|foreground/);
});
test("lost worker and replay without a current reservation stay unknown", () => {
  const events = [event("job/started", job)];
  const jobSnapshot = { jobs: [{ ...job, status: "running" }], through: 1 };
  assert.equal(backgroundJobs("A", { events, jobSnapshot }, false)[0].status, "unknown");
  assert.equal(backgroundJobs("A", { events, jobSnapshot }, true)[0].status, "running");
  assert.equal(backgroundJobs("A", { events, jobSnapshot: { jobs: [], through: 1 } }, true)[0].status, "unknown");
});
test("legacy descriptions never borrow a different session or echo the command", () => {
  const events = [
    event("tool/call", { session_id: "B", "call-id": "source", name: "bash", arguments: { description: "unrelated" } }),
    event("job/started", { ...job, description: job.command }),
  ];
  assert.equal(backgroundJobs("A", { events }, true)[0].description, "12345678");
});
