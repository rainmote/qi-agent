import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import test from "node:test";
import { ReviewWatches } from "./review-watch.js";
import type { WorkspaceRegistry } from "./workspaces.js";

test("review permits require a current confirmation and cannot outlive the ordered stream", async () => {
  const registry = new ReviewWatches();
  const workspace = { onRevoke: () => () => {} } as unknown as WorkspaceRegistry;
  const scope = { workspace: "A", session: "S", repository: "fixture/repo" };
  const authorization = "scope";
  async function connect(recheck?: () => Promise<void>) {
    let data = "";
    const stream = Object.assign(new EventEmitter(), {
      headersSent: true, destroyed: false, writeHead() {},
      write(chunk: string) { data += chunk; }, end(chunk: string) { data += chunk; },
    });
    await registry.subscribe(stream as unknown as ServerResponse, authorization, [], workspace, [], [],
      async () => {}, scope, recheck);
    const watch = JSON.parse(data.split("\n")[1].slice(6)).id;
    return { watch, stream, data: () => data };
  }
  const first = await connect();
  const stale = registry.confirm(first.watch, authorization);
  const nonce = registry.confirm(first.watch, authorization);
  const input = { ...scope, authorization, watch: first.watch, nonce };
  await assert.rejects(registry.display("A", { ...input, nonce: stale }));
  await assert.rejects(registry.display("B", input));
  await assert.rejects(registry.display("A", { ...input, session: "other" }));
  await Promise.all([registry.display("A", input), registry.display("A", input)]);
  assert.equal(first.data().match(/event: display/g)?.length, 1);
  assert.equal(registry.confirm(first.watch, authorization), undefined);
  let resume!: () => void, started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const second = await connect(async () => { started(); await gate; });
  const pending = registry.display("A", { ...input, watch: second.watch, nonce: registry.confirm(second.watch, authorization) });
  await ready;
  const revision = { authorization, number: 7, base: "base", head: "head" };
  const ticket = registry.issue(revision);
  assert.throws(() => registry.take(ticket, "wrong"));
  assert.deepEqual(registry.take(ticket, authorization), revision);
  assert.throws(() => registry.take(ticket, authorization));
  const unused = registry.issue(revision);
  registry.deny();
  resume();
  await pending;
  assert.throws(() => registry.take(unused, authorization));
  assert.match(first.data(), /event: display[\s\S]*event: revoked/);
  assert.match(second.data(), /event: revoked/);
  assert.doesNotMatch(second.data(), /event: display/);
  const third = await connect();
  const proof = registry.confirm(third.watch, authorization);
  third.stream.emit("close");
  await registry.display("A", { ...input, watch: third.watch, nonce: proof });
  assert.doesNotMatch(third.data(), /event: display/);
});
