// Keep the oracle independent of test discovery. Node can report skip/todo as
// test:pass, even when the marker is the empty string and the process exits 0.
import { tap } from 'node:test/reporters';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const interaction = 'production Web trust, cancellation, recovery and composer E2E';
const review = 'offline browser → trusted workers → managed Git review → loopback GitHub ';
const twins = 'two tabs keep simultaneous same-ID sends, streams and equal command IDs isolated';
const scenarios = [
  'adding a project asks before any turn, cancel preserves the draft and failure never submits',
  'stop works inside approval, handles failure, suppresses repeat clicks and survives refresh',
  'composer menu, IME, multiline draft, focus and responsive geometry remain usable',
  'stop cancels a blocking direct-command approval even when no model turn is running',
  'trust inheritance is respected and an approved real write succeeds only after approval',
  'trust management revokes an inherited directory without changing parent trust or submitting a draft',
  'declining trust persists, stays visible and does not trust a sibling project',
  'after disconnect a duplicate session ID writes only to the selected workspace',
  'a finishing run cannot unlock a new submission while its stop request is still in flight',
  'workspace Markdown links use authorized preview and actual sandboxed new-tab content',
  'MCP import, explicit connection, tool selection, model approval and revocation',
  'model continuation preserves history and completed tool effects across refresh',
  'branch from a durable turn without replaying a write or rolling back files',
  'two tabs resend one discarded attachment and reconcile the lost acceptance',
  'another tab clears before reconciliation, both tabs send independent new messages',
  'cumulative read pressure preserves original output in the reopened transcript',
  'stop a managed process and reconcile a lost direct-child receipt',
  'live background jobs and pinned Git patches use the trusted session',
  'real workspace search reaches an early event without submitting a turn',
  'PTC reads two files and asks for approval before writing the program result',
  'lost two-tab acceptance survives two isolated daemon restarts',
];
const path = name => resolve('apps/web/tests', `${name}-e2e.test.ts`);
const expected = new Map([
  [interaction, path('interaction')], [twins, path('workspace-twins')],
  ...['original', 'ordered display', 'bilingual consent'].map(name => [review + name, path('review')]),
  ...scenarios.map(name => [name, path('interaction')]),
]);
const source = file => file?.startsWith('file:') ? fileURLToPath(file) : file && resolve(file);

export default async function* report(events) {
  const pending = new Map(expected), invalid = [];
  // Serial files and ordered test:start/pass events also work on Node 22,
  // where testId, parentId and entryFile are not always available.
  let parent;
  async function* observe() {
    for await (const event of events) {
      const { type, data } = event;
      if (type === 'test:start' && data.nesting === 0) parent = data;
      if (type === 'test:pass' || type === 'test:fail') {
        const { name, nesting } = data;
        const file = pending.get(name);
        const correctParent = scenarios.includes(name)
          ? nesting === 1 && parent?.name === interaction && source(parent.file) === file &&
            (data.parentId === undefined || data.parentId === parent.testId)
          : nesting === 0;
        if (type !== 'test:pass' || Object.hasOwn(data, 'skip') || Object.hasOwn(data, 'todo') || !file ||
            source(data.file) !== file || (data.entryFile && source(data.entryFile) !== file) || !correctParent) {
          invalid.push({ name, file: data.file, nesting });
        } else pending.delete(name);
        if (nesting === 0) parent = undefined;
      }
      yield event;
    }
  }
  yield* tap(observe());
  if (invalid.length || pending.size) {
    process.exitCode = 1;
    yield `# Incomplete Web E2E ${JSON.stringify({ missing: [...pending.keys()], invalid })}\n`;
  }
}
