// Node's test runner can exit zero with filtered, skipped or empty suites.
// Preserve the TAP stream and refuse incomplete production E2E evidence.
import { tap } from 'node:test/reporters';

const interaction = 'production Web trust, cancellation, recovery and composer E2E';
const review = 'offline browser → trusted workers → managed Git review → loopback GitHub ';
const required = [interaction, ...['original', 'ordered display', 'bilingual consent'].map(name => review + name)];

export default async function* report(source) {
  const passed = new Set();
  const scenarios = new Set();
  const invalid = [];
  async function* observe() {
    for await (const event of source) {
      const { type, data } = event;
      if (type === 'test:pass' || type === 'test:fail') {
        const names = data.nesting === 0 ? passed : scenarios;
        if (type === 'test:fail' || data.skip || data.todo || names.has(data.name)) invalid.push(data.name);
        else names.add(data.name);
      }
      yield event;
    }
  }
  yield* tap(observe());
  const missing = required.filter(name => !passed.has(name));
  if (invalid.length || missing.length || scenarios.size < 21) {
    process.exitCode = 1;
    yield `# Incomplete Web E2E ${JSON.stringify({ missing, invalid, scenarios: scenarios.size })}\n`;
  }
}
