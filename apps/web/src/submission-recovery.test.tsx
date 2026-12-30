import assert from "node:assert/strict";
import test from "node:test";
import { api, uncertainOperation } from "./api";

const workspace = "1234567890abcdef";
const payload = { message: [{ type: "text", text: "draft" }, {
  type: "attachment", workspaceId: workspace, id: "fixture-upload-1", name: "draft.txt", mime: "text/plain", size: 4,
}] };

for (const outcome of ["failed", "pending", "uncertain", "disconnect", "status-offline", "already-failed"]) {
  test(`manual retry preserves the captured submission and settles only conclusive failures (${outcome})`, async t => {
    const storage = new Map<string, string>();
    const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    } });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
      else Reflect.deleteProperty(globalThis, "sessionStorage");
    });
    const bodies: string[] = [];
    let checks = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url.includes("/operations/")) {
        if (++checks > 1 && outcome === "status-offline") return Response.json({ ok: false, error: { message: "offline" } }, { status: 503 });
        return Response.json({ ok: true, result: { status: checks > 1 && outcome === "already-failed" ? "failed" : "not_found" } });
      }
      bodies.push(String(init.body));
      if (bodies.length === 1 || outcome === "disconnect") throw new TypeError("lost response");
      return Response.json({ ok: false, error: { message: outcome, data: { status: outcome } } }, { status: 400 });
    });
    await assert.rejects(api.rpc("same", "turn.submit", payload, workspace), uncertainOperation);
    const first = api.pendingOperation("same", workspace)!;
    assert.equal((await api.operationStatus("same", workspace)).status, "not_found");
    assert.equal(bodies.length, 1);
    const conclusive = outcome === "failed" || outcome === "already-failed";
    await assert.rejects(api.retryOperation("same", workspace));
    assert.equal(checks, 2);
    assert.equal(bodies.length, ["already-failed", "status-offline"].includes(outcome) ? 1 : 2);
    if (bodies.length === 2) assert.equal(bodies[1], bodies[0]);
    assert.deepEqual(api.pendingOperation("same", workspace), conclusive ? null : first);
    assert.equal(api.pendingOperation("same", "aaaaaaaaaaaaaaaa"), null);
  });
}
