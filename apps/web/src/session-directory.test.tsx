import assert from "node:assert/strict";
import test from "node:test";
import { api, type Bootstrap } from "./api";
import { draftPresetId } from "./use-web-startup";
import { nextCatalogRequests, readNavigation, registerSession, sameSession, sessionDirectory, updateCatalog, visibleGroups } from "./session-directory";

test("resetting a draft while discovery completes cannot blank the available default", () => {
  const presets = ["other", "standard"].map(id => ({ id, name: id, trust: "system" as const }));
  assert.equal(draftPresetId([], ""), "");
  assert.equal(draftPresetId(presets, ""), "standard");
  assert.equal(draftPresetId(presets, "other"), "other");
  assert.equal(draftPresetId(presets.slice(0, 1), "standard"), "other");
});

const metadata: Bootstrap = {
  workspaces: ["a", "b", "c", "d", "e"].map(id => ({ id, name: id, path: "/" + id, addedAt: "" })),
  catalogs: [], activeWorkspaceId: "a",
};
const row = { id: "same", name: "Test", workspaceId: "b", label: "release", path: "", updatedAt: null, eventCount: 0, messageCount: 0 };

test("progressive startup requests workspace metadata, then scoped lists", async t => {
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (path: string) => {
    paths.push(path);
    return Response.json({ ok: true, result: paths.length === 1 ? metadata : [] });
  });
  await api.bootstrap(); await api.listSessions("a/b");
  assert.deepEqual(paths, ["/api/bootstrap?progressive=1", "/api/sessions?workspace=a%2Fb"]);
});

test("a deep link can only be missing after its own catalog loads", () => {
  const initial = sessionDirectory(metadata);
  const target = "#workspace=b&session=same";
  assert.ok(readNavigation(initial, target).pending);
  assert.ok(readNavigation(initial, "").pending);
  assert.equal(readNavigation(initial, "#workspace=b").pending, false);
  assert.deepEqual(nextCatalogRequests(initial, "b"), ["b"]);
  const failed = updateCatalog(initial, "b", old => ({ ...old, state: "error" }));
  assert.ok(readNavigation(failed, target).failed);
  assert.equal(readNavigation(failed, target).missing, false);
  const ready = updateCatalog(failed, "b", old => ({ ...old, state: "ready" }));
  assert.ok(readNavigation(ready, target).missing);
  const confirmed = registerSession(ready, row);
  assert.equal(readNavigation(confirmed, target).session, row);
  assert.ok(readNavigation(confirmed, "#workspace=gone&session=same").missing);
  assert.equal(registerSession(confirmed, { ...row, workspaceId: "gone" }), confirmed);
});

test("an empty workspace never opens a default namesake, even before its catalog settles", () => {
  const initial = sessionDirectory(metadata);
  const local = { ...row, workspaceId: "a" };
  const ready = registerSession(registerSession(initial, row), local);
  for (const data of [initial, updateCatalog(initial, "a", c => ({ ...c, state: "error" })), ready]) {
    const route = readNavigation(data, "#workspace=&session=same");
    assert.deepEqual([route.session, route.pending, route.failed, route.missing], [undefined, false, false, true]);
  }
  assert.equal(readNavigation(ready, "#session=same").session, local);
  assert.equal(readNavigation(ready, "#workspace=b&session=same").session, row);
});

test("history overtakes the bounded background queue and search keeps unresolved groups", () => {
  let data = sessionDirectory(metadata);
  for (const id of ["a", "b", "c"]) data = updateCatalog(data, id, old => ({ ...old, state: "loading" }));
  assert.deepEqual(nextCatalogRequests(data, "a"), []);
  assert.deepEqual(nextCatalogRequests(data, "e"), ["e"]);
  data = updateCatalog(data, "a", old => ({ ...old, state: "ready" }));
  data = updateCatalog(data, "b", old => ({ ...old, state: "ready", sessions: [row] }));
  data = updateCatalog(data, "d", old => ({ ...old, state: "error" }));
  assert.deepEqual(visibleGroups(data, " RELEASE ", "recent").map(group => group.workspace.id), ["b", "c", "d", "e"]);
  assert.deepEqual(visibleGroups(data, "missing", "name").map(group => group.state), ["loading", "error", "waiting"]);
  assert.deepEqual(nextCatalogRequests(data, "b"), ["e"]);
});

test("populated legacy catalogs, duplicate IDs and stale refreshes keep workspace boundaries", () => {
  const other = { ...row, workspaceId: "a", label: "private" };
  const data = sessionDirectory({ ...metadata, catalogs: [{ workspaceId: "b", sessions: [row, other] },
    { workspaceId: "a", sessions: [other] }, { workspaceId: "e", sessions: [] }] });
  assert.equal(readNavigation(data, "").session, other);
  assert.equal(readNavigation(data, "#workspace=b&session=same").session, row);
  assert.equal(readNavigation(data, "#workspace=e&session=same").missing, true);
  assert.equal(sameSession(row, other), false);
  assert.deepEqual(visibleGroups(data, "private", "name").flatMap(group => group.sessions), [other]);
  const refreshed = registerSession(data, { ...row, name: "changed" });
  assert.equal(readNavigation(refreshed, "").session, other);
  assert.equal(readNavigation(refreshed, "#workspace=b&session=same").session?.name, "changed");
  assert.equal(readNavigation(data, "#workspace=b&session=same").session?.name, "Test");
});
