import assert from "node:assert/strict";
import test from "node:test";
import { mergeReload, reloadSelectors, wasReloaded } from "./provider-reload";
import type { ProviderReloadIssue, ProviderReloadResult, SessionSummary } from "./types";
import type { Catalog } from "./session-directory";

const a = { workspaceId: "alpha", sessionId: "same" }, b = { workspaceId: "beta", sessionId: "same" };
const legacy = { sessionId: "same", sessionName: "Twin", message: "timeout" };
const failure = (target: typeof a) => ({ ...legacy, ...target });
const failed = (...failures: ProviderReloadIssue[]): ProviderReloadResult => ({ scope: "open-web-sessions", applied: [], failures });
const catalog = (workspaceId: string, state: Catalog["state"] = "ready"): Catalog => ({ workspaceId, state,
  sessions: [{ workspaceId, id: "same" } as SessionSummary] });

test("a retry keeps the other twin's success and replaces only the addressed failure", () => {
  const initial = failed(failure(a), failure(b), { ...legacy, sessionId: "unrelated" });
  assert.deepEqual(reloadSelectors(initial, [catalog("alpha"), catalog("beta")]), [a, b]);
  const offline = { ...failure(b), code: "session_not_open" as const, message: "offline" };
  const first = mergeReload(initial, { ...failed(offline), applied: ["same"], appliedTargets: [a],
    warnings: [{ ...failure(a), message: "alpha warning" }] }, [a, b]);
  assert.deepEqual(first.failures, [offline, initial.failures[2]]);
  assert.ok(wasReloaded(first, { workspaceId: "alpha", id: "same" }));
  assert.ok(!wasReloaded(first, { workspaceId: "beta", id: "same" }));
  const final = mergeReload(first, { ...failed(), applied: ["same"], appliedTargets: [b], warnings: [
    { ...failure(b), message: "beta warning" }, { ...failure(b), message: "second warning" }] }, [b]);
  assert.deepEqual(final.appliedTargets, [a, b]);
  assert.deepEqual(final.applied, ["same", "same"]);
  assert.deepEqual(final.failures, [initial.failures[2]]);
  assert.deepEqual(final.warnings?.map(w => w.message), ["alpha warning", "beta warning", "second warning"]);
});

test("a missing, unscoped or different success cannot clear a scoped failure", () => {
  const initial = failed(failure(b));
  for (const receipt of [failed(), { ...failed(), applied: ["same"] },
    { ...failed(), applied: ["same"], appliedTargets: [a] }, { ...failed(), applied: ["same"], appliedTargets: [] }]) {
    const merged = mergeReload(initial, receipt, [b]);
    assert.deepEqual(merged.failures, initial.failures);
    assert.deepEqual(merged.applied, []);
  }
});

test("legacy strings require a unique ID in both report and complete directory", () => {
  const alpha = catalog("alpha");
  for (const catalogs of [[], [alpha, catalog("beta")], [alpha, catalog("beta", "error")], [catalog("alpha", "loading")]])
    assert.deepEqual(reloadSelectors(failed(legacy), catalogs), []);
  for (const report of [failed(legacy, legacy), failed({ ...legacy, code: "ambiguous_session" }),
    { ...failed(legacy), applied: ["same"] }, failed({ ...legacy, workspaceId: " " }), failed({ ...legacy, sessionId: "a".repeat(257) })])
    assert.deepEqual(reloadSelectors(report, [alpha]), []);
  assert.deepEqual(reloadSelectors(failed(legacy, failure(b)), [alpha]), [b]);
  assert.deepEqual(reloadSelectors(failed(failure(a), failure(a), failure(b)), []), [a, b]);
  const single = failed(legacy);
  assert.deepEqual(reloadSelectors(single, [alpha]), ["same"]);
  for (const result of [{ ...failed(), applied: ["same"] }, { ...failed(), applied: ["same"], appliedTargets: [a] }]) {
    const next = mergeReload(single, result, ["same"]);
    assert.deepEqual(next.applied, ["same"]);
    assert.deepEqual(next.failures, []);
  }
  const ambiguous = mergeReload(single, failed({ ...legacy, code: "ambiguous_session" }), ["same"]);
  assert.deepEqual(reloadSelectors(ambiguous, [alpha]), []);
});

test("a partial retry preserves skipped ambiguous records and upgrades a unique legacy failure to its returned scope", () => {
  const unknown = { ...legacy, code: "ambiguous_session" as const };
  const other = { ...legacy, sessionId: "other" };
  const initial = failed(unknown, failure(b), other);
  const next = mergeReload(initial, { ...failed({ ...other, workspaceId: "alpha" }), applied: ["same"], appliedTargets: [b] }, [b, "other"]);
  assert.deepEqual(next.failures, [unknown, { ...other, workspaceId: "alpha" }]);
  assert.deepEqual(reloadSelectors(next, []), [{ workspaceId: "alpha", sessionId: "other" }]);
});
