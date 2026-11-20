// Each program gets a fresh, memory-limited QuickJS/Wasm instance. Only JSON
// crosses the guest boundary. Never evaluate guest source in the Node host.
const { createInterface } = require('node:readline');
const { once } = require('node:events');

function send(frame) {
  return process.stdout.write(JSON.stringify(frame) + '\n');
}

// This self-contained function runs inside QuickJS.
function installBindings(names, enqueue, display) {
  class ToolCallError extends Error {
    constructor(toolName, message) {
      super(message);
      this.name = 'ToolCallError';
      this.toolName = toolName;
    }
  }
  function jsonArgument(value, parents = new Set()) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
        (typeof value === 'number' && Number.isFinite(value))) return value;
    if (typeof value !== 'object' || parents.has(value) || parents.size > 64 ||
        Object.getOwnPropertySymbols(value).length) throw Error('Expected lossless JSON arguments');
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (!array && proto !== null && proto !== Object.prototype) throw Error('Expected a JSON object');
    const copy = array ? [] : Object.create(null);
    parents.add(value);
    const keys = Object.keys(value);
    if (array && keys.length !== value.length) throw Error('Expected a dense JSON array');
    for (const [index, key] of keys.entries()) {
      if (array && String(index) !== key) throw Error('Invalid array property');
      copy[key] = jsonArgument(value[key], parents);
    }
    parents.delete(value);
    return copy;
  }
  const originals = new WeakMap();
  const tools = Object.create(null);
  for (const name of names) {
    tools[name] = async args => {
      let encoded;
      try {
        encoded = JSON.stringify(jsonArgument(args));
      } catch { /* The failed attempt still counts against the program allowance. */ }
      const reply = JSON.parse(await enqueue(name, encoded ?? 'null'));
      if (!reply.ok) throw new ToolCallError(name, reply.error);
      if (reply.value !== null && typeof reply.value === 'object') {
        originals.set(reply.value, { snapshot: JSON.stringify(reply.value), text: reply.content, images: reply.images });
      }
      return reply.value;
    };
  }
  function inspect(...values) {
    for (const value of values) {
      const images = new Set();
      const structured = JSON.stringify(value, (_, item) => {
        const original = originals.get(item);
        if (original?.images !== undefined) images.add(original.images);
        return item;
      });
      const original = originals.get(value);
      const text = original && structured === original.snapshot ? original.text :
        typeof value === 'string' ? value : structured ?? String(value);
      display(text, JSON.stringify([...images]));
    }
  }
  Object.assign(globalThis, { tools, inspect, ToolCallError, console: { log: inspect, warn: inspect, error: inspect } });
}

async function run(lines, { code, names, timeoutMs, allowance }) {
  const { newQuickJSWASMModuleFromVariant } = require('quickjs-emscripten-core');
  const variant = require('@jitl/quickjs-singlefile-cjs-release-sync').default;
  const { transform } = require('sucrase');
  const js = transform('(async () => {\n' + code + '\n})()', { transforms: ['typescript'], disableESTransforms: true }).code;
  const module = await newQuickJSWASMModuleFromVariant(variant);
  const vm = module.newContext();
  const deadline = Date.now() + timeoutMs;
  vm.runtime.setMemoryLimit(64 * 1024 * 1024);
  vm.runtime.setMaxStackSize(512 * 1024);

  let fatal, attempts = 0, outputLeft = 16384, truncated = false, reportedTruncation = false;
  let queuedChars = 0;
  const queue = [], bindings = new Set(names), validImages = new Set(), shownImages = new Set();
  vm.runtime.setInterruptHandler(() => Boolean(fatal) || Date.now() >= deadline);
  const enqueue = vm.newFunction('enqueue', (nameRef, argsRef) => {
    const name = vm.getString(nameRef);
    if (++attempts > allowance) fatal = 'Program exceeded its allowance of ' + allowance + ' tool calls.';
    if (fatal) throw Error(fatal);
    const encoded = vm.getString(argsRef);
    queuedChars += encoded.length;
    if (queuedChars > 2 * 1024 * 1024) {
      fatal = 'Pending tool arguments exceed 2 MiB. Split the batch.';
      throw Error(fatal);
    }
    const args = JSON.parse(encoded);
    if (!bindings.has(name)) throw Error('Unknown program binding');
    const deferred = vm.newPromise();
    queue.push({ name, args, deferred });
    return deferred.handle;
  });
  const display = vm.newFunction('display', (textRef, imagesRef) => {
    const text = vm.getString(textRef) + '\n';
    const images = JSON.parse(vm.getString(imagesRef)).filter(id => validImages.has(id) && !shownImages.has(id));
    for (const id of images) shownImages.add(id);
    if (text.length > outputLeft) truncated = true;
    if (outputLeft || images.length || (truncated && !reportedTruncation)) send({ type: 'output', text: text.slice(0, outputLeft), images, truncated });
    reportedTruncation ||= truncated;
    outputLeft = Math.max(0, outputLeft - text.length);
  });
  const install = vm.unwrapResult(vm.evalCode('(' + installBindings.toString() + ')'));
  const catalog = vm.unwrapResult(vm.evalCode(JSON.stringify(names)));
  vm.unwrapResult(vm.callFunction(install, vm.undefined, catalog, enqueue, display)).dispose();
  for (const ref of [install, catalog, enqueue, display]) ref.dispose();

  const program = vm.unwrapResult(vm.evalCode(js, 'program.js', { type: 'global' }));
  for (;;) {
    if (Date.now() >= deadline) throw Error('Program timed out.');
    vm.unwrapResult(vm.runtime.executePendingJobs(256));
    if (fatal) throw Error(fatal);
    const state = vm.getPromiseState(program);
    if (state.type === 'rejected') {
      const reason = vm.dump(state.error);
      throw Error(reason?.message ?? String(reason));
    }
    if (state.type === 'fulfilled') {
      if (queue.length) throw Error('Await tool calls before ending the program.');
      return { truncated };
    }
    if (!queue.length && vm.runtime.hasPendingJob()) continue;
    if (!queue.length) throw Error('Program is waiting on a promise with no pending tools.');
    const batch = queue.splice(0);
    queuedChars = 0;
    for (let start = 0; start < batch.length; start += 10) {
      const chunk = batch.slice(start, start + 10);
      if (!send({ type: 'calls', calls: chunk.map(({ name, args }) => ({ name, args })) })) await once(process.stdout, 'drain');
      const line = await lines.next();
      if (line.done) throw Error('Tool dispatcher disconnected.');
      const results = JSON.parse(line.value);
      if (!Array.isArray(results) || results.length !== chunk.length) throw Error('Incomplete tool batch response.');
      chunk.forEach(({ deferred }, i) => {
        if (results[i].images) validImages.add(results[i].images);
        const reply = vm.newString(JSON.stringify(results[i]));
        deferred.resolve(reply);
        reply.dispose();
        deferred.dispose();
      });
    }
  }
}

async function main() {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    const lines = input[Symbol.asyncIterator]();
    const first = await lines.next();
    if (!first.done) send({ type: 'done', ...await run(lines, JSON.parse(first.value)) });
  } catch (error) {
    const message = error.code === 'MODULE_NOT_FOUND' ? 'PTC dependencies missing. Run npm ci in the qi-agent installation.' : String(error.message || error);
    send({ type: 'failed', error: message.slice(0, 2000) });
  } finally {
    input.close();
    process.stdin.destroy();
  }
}
main();
