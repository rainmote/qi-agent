import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const { scripts } = JSON.parse(read('package.json'));
const ci = read('.github/workflows/ci.yml');
const job = id => ci.split(`\n  ${id}:\n`)[1].split(/\n  [\w-]+:\n/)[0];

test('Linux and the isolated maintenance command both run interaction and all three review scenarios', () => {
  const check = JSON.parse(read('maintenance/checks.json')).web_checks.find(item => item.id === 'daemon-web-e2e');
  assert.deepEqual(check.argv, ['npm', 'run', 'test:web-e2e']);
  const container = read('.github/workflows/maintenance-container.yml');
  assert.equal(container.match(/- '\.github\/scripts\/web-e2e-report\.mjs'/g)?.length, 2);
  assert.match(container, /github.event.pull_request.head.repo.full_name == github.repository/);
  const run = scripts['test:web-e2e:built'] ?? scripts['test:web-e2e'];
  assert.match(run, /interaction-e2e\.test\.ts/);
  assert.match(run, /review-e2e\.test\.ts/);
  assert.match(run, /apps\/web\/tests\/workspace-twins-e2e\.test\.ts/);
  assert.match(run, /--test-concurrency=1/);
  assert.match(run, /--test-reporter=\.\/.github\/scripts\/web-e2e-report\.mjs/);
  assert.match(scripts['test:web-e2e'], /web:build && cargo build --locked .* && npm run test:web-e2e:built$/);
  assert.match(job('test'), /if: runner.os == 'Linux'\n +run: npm run test:web-e2e:built/);
});

test('both offline E2E entry points bind the freshly built debug daemon and Clippy cannot update the lock', () => {
  assert.match(scripts['test:web-e2e:built'], /^QI_AGENT_BIN="\$PWD\/apps\/tui-rs\/target\/debug\/qi-agent" tsx --test /);
  assert.match(job('test'), /run: cargo clippy --locked --manifest-path apps\/tui-rs\/Cargo.toml --all-targets -- -D warnings/);
});

test('CI keeps native coverage, two complete browser lanes, mandatory receipts and a blocking UI Gate', () => {
  assert.match(ci, /^permissions:\n  contents: read\n\n/m);
  assert.doesNotMatch(ci, /: write\b|pull_request_target|continue-on-error|retry-capacity/);
  const integration = job('test');
  assert.match(integration, /os: \[ubuntu-24.04, macos-15\]/);
  for (const command of ['cargo test', 'cargo clippy', 'npm run test:web', 'npm run test:desktop-rust',
    'npm run test:desktop-unit', 'npm run test:acp', 'bb test', 'npm run test:maintenance']) {
    const step = integration.split('      - ').find(step => step.includes(command + '\n') || step.includes(command + ' '));
    assert.ok(step, command);
    assert.doesNotMatch(step, /if:/, command);
  }
  assert.match(integration, /if: runner.os == 'macOS'[\s\S]*expect apps\/tui-rs\/tests\/pty-smoke.exp/);
  const headless = job('web-headless');
  assert.match(headless, /os: ubuntu-24.04\n +browser: chromium/);
  assert.match(headless, /os: macos-15\n +browser: webkit/);
  assert.match(headless, /run: npm run test:web-headless -- --browser \$\{\{ matrix.browser }} --artifacts/);
  assert.doesNotMatch(headless, /--suite |--timeout-ms /);
  assert.match(headless, /if: always\(\)\n +run: node \.github\/scripts\/check-ui-evidence\.mjs/);
  assert.match(headless, /if: always\(\)\n +uses: actions\/upload-artifact@[\s\S]*if-no-files-found: error/);
  assert.match(headless, /web-headless-.*-attempt-\$\{\{ github.run_attempt }}/);
  assert.match(integration, /if: runner.os == 'Linux'\n +run: npm run test:web-browser:ci/);
  assert.match(integration, /if: runner.os == 'Linux'\n +run: node --test \.github\/scripts\/ci-\*\.test\.mjs/);
  for (const name of ['typecheck', 'test:web-ui', 'test:ui:receipts', 'web:build']) {
    const step = integration.split('      - ').filter(step => step.includes(`npm run ${name}\n`));
    assert.equal(step.length, 1, name);
    assert.match(step[0], /if: runner.os == 'Linux'/);
    assert.ok(!headless.includes(`npm run ${name}`));
  }
  assert.match(scripts['test:ui'], /^npm run typecheck && npm run test:web-ui && npm run test:ui:receipts && node apps\/web\/tests\/headless-e2e.mjs$/);
  assert.match(job('ui-gate'), /needs: \[test, web-headless\]\n +if: always\(\)/);
  for (const input of ['INTEGRATION_RESULT', 'UI_RESULT']) assert.ok(job('ui-gate').includes(`test "$${input}" = success`));
});
