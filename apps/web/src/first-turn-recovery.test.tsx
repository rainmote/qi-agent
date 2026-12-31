import assert from "node:assert/strict";
import test from "node:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Timeline } from "./Timeline";
import { fromSnapshot } from "./projection";
import { fixtureSnapshot } from "./timeline-fixture-data";

function timeline(status: "failed" | "uncertain") {
  const projection = fromSnapshot({
    ...fixtureSnapshot(0), state: { phase: "idle" },
    events: [{ id: "result", type: "agent/run/end", seq: 1, at: "2026-12-31T00:00:00Z",
      data: { "run-id": "first", status, reason: "provider-error" } }],
  });
  return renderToStaticMarkup(<Timeline projection={projection} scrollRef={createRef()}
    onContinue={() => {}} onModelSettings={() => {}} />);
}

test("model setup is separate from the sole action that continues a failed turn", () => {
  const html = timeline("failed");
  assert.match(html, /aria-haspopup="dialog"[^>]*>检查模型设置/);
  const outcome = html.match(/class="run-outcome failed"[^>]*>(.*?)<\/div>/s)?.[1];
  assert.ok(outcome);
  assert.match(outcome, /aria-label="继续生成"/);
  assert.equal(outcome.match(/<button/g)?.length, 1);
});

test("an uncertain turn never offers to resend or reconfigure", () => {
  assert.doesNotMatch(timeline("uncertain"), /检查模型设置|继续生成/);
});
