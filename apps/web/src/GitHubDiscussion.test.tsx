import assert from "node:assert/strict";
import test from "node:test";
import { locations } from "./GitHubDiscussion";

test("review coordinates distinguish deletions, additions, context, stale rows and hunk jumps", () => {
  const diff = ["--- before", "+++ after", "@@ -2,2 +2,2 @@", "-old", "+new", " context",
    "\\ No newline at end of file", "@@ -8 +9 @@", "-old", "+new"].join("\n");
  const row = { path: "file", side: "RIGHT" as const, line: 2, stale: false, body: "new" };
  const rows = locations(diff, [row, { ...row, side: "LEFT", body: "old" }, { ...row, line: 3 },
    { ...row, side: "LEFT", line: 3 }, { ...row, line: 9 }, { ...row, stale: true },
    { ...row, line: 8 }, { ...row, line: null }]);
  assert.equal(rows.get(3)?.[0].body, "old");
  assert.deepEqual(rows.get(4), [row]);
  assert.equal(rows.get(5)?.length, 2);
  assert.equal(rows.get(9)?.length, 1);
  assert.equal(rows.size, 4);
});
