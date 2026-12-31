import assert from "node:assert/strict";
import test from "node:test";
import { captureAnchor, joinedLayout, restoreAnchor, timelineLayout, visibleRange } from "./virtual-timeline";

const rows = Array.from({ length: 10_000 }, (_, index) => ({ id: `row-${index}`, estimate: 100 }));

test("ten thousand rows keep a bounded viewport window at the start, middle and end", () => {
  const layout = timelineLayout(rows, new Map(), 700);
  for (const top of [0, 500_000, 999_400]) {
    const range = visibleRange(layout, top, 600);
    assert.ok(range.end - range.start <= 19);
    assert.ok(layout.offsets[range.start] <= top);
    assert.ok(layout.offsets[range.end] >= top + 600);
  }
});

test("history scroll anchors survive late insertion and height changes above the viewport", () => {
  const before = timelineLayout(rows, new Map(), 700);
  const anchor = captureAnchor(before, 500_037);
  assert.deepEqual(anchor, { id: "row-5000", offset: 37 });
  const changed = timelineLayout([{ id: "late", estimate: 260 }, ...rows],
    new Map([["row-20", { width: 700, height: 500 }]]), 700);
  assert.equal(restoreAnchor(changed, anchor), 500_697);
  assert.deepEqual(captureAnchor(changed, restoreAnchor(changed, anchor)!), anchor);
});

test("new output does not move a history anchor; resized narrow rows invalidate stale measurements", () => {
  const measured = new Map([["row-1", { width: 700, height: 450 }]]);
  const before = timelineLayout(rows, measured, 700);
  const anchor = captureAnchor(before, 1_023);
  const appended = timelineLayout([...rows, { id: "new-output", estimate: 350 }], measured, 700);
  assert.equal(restoreAnchor(appended, anchor), 1_023);
  const narrow = timelineLayout(rows, measured, 320);
  assert.equal(narrow.total, 1_000_000);
  assert.equal(before.total, 1_000_350);
  assert.equal(restoreAnchor(narrow, anchor), 673);
});

test("empty layouts and removed anchors recover without invalid offsets", () => {
  const empty = timelineLayout([], new Map(), 700);
  assert.deepEqual(visibleRange(empty, 0, 500), { start: 0, end: 0 });
  assert.equal(captureAnchor(empty, 0), null);
  assert.equal(restoreAnchor(empty, { id: "gone", offset: 40 }), null);
});

test("a separate live layout has the same windows and anchors as a single list at every split", () => {
  const records = rows.slice(0, 6);
  const measured = new Map([["row-2", { width: 700, height: 189.5 }]]);
  const layout = (items: typeof records) => timelineLayout(items, measured, 700);
  const full = layout(records);
  for (let split = 0; split <= records.length; split++) {
    const joined = joinedLayout(layout(records.slice(0, split)), layout(records.slice(split)));
    assert.equal(joined.total, full.total);
    assert.deepEqual(full.offsets.map((_, i) => joined.offset(i)), full.offsets);
    for (const top of [-38, 0, 99, 100, 192, 370, 389.5, 501, 700]) {
      assert.deepEqual(joined.range(top, 180, 50), visibleRange(full, top, 180, 50));
      const anchor = captureAnchor(full, top);
      assert.deepEqual(joined.capture(top), anchor);
      assert.equal(joined.restore(anchor), restoreAnchor(full, anchor));
    }
  }
  const empty = joinedLayout(layout([]), layout([]));
  assert.deepEqual(empty.range(0, 400), { start: 0, end: 0 });
  assert.equal(empty.capture(0), null);
});

test("growing the live answer preserves an anchor in either segment; a clear retires both", () => {
  const history = timelineLayout(rows, new Map(), 700);
  const live = (estimate: number) => joinedLayout(history, timelineLayout([{ id: "stream", estimate }], new Map(), 700));
  const before = live(200), after = live(4000);
  for (const top of [500_013, history.total + 21]) {
    const anchor = before.capture(top);
    assert.equal(after.restore(anchor), top);
    const empty = timelineLayout([], new Map(), 700);
    assert.equal(joinedLayout(empty, empty).restore(anchor), null);
  }
});
