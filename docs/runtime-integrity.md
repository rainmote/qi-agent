# Run outcomes and context integrity

Actual CLI entries (including daemon-backed workers) stamp new session events
with `sample_kind`, `source_sha`, `profile_sha256` and `session_id`. A mock profile
is fixture traffic; CI is labelled ci. `QI_AGENT_SAMPLE_KIND` may explicitly mark
fixture/ci/unclassified traffic; it cannot turn a mock profile into production.
Direct plugin boots without entry provenance remain unclassified. These labels
are provenance conventions, not an authentication or billing guarantee.

The source SHA is emitted only for a clean source checkout; modified tracked
files, untracked source/plugins and unavailable Git evidence keep it null. The
profile fingerprint covers the effective entry configuration and provider/mode
overrides, without persisting its text or credentials. Every resumed entry adds
a `session/source` marker; earlier records retain their original classification.
This does not retroactively label historical tests as production.

Every admitted native run has a `run-id`, a durable `agent/run/start`, and one
`agent/run/end`. The existing live `agent.run/end` notification carries the same
terminal fields. Child registry runs have separate `subagent/run/start` and
`subagent/run/end` records; `execution-run-id` links a registry result to the
native child run when available. Queued child messages keep the active run ID.

| Status | Meaning | Legacy `stop-reason` |
| --- | --- | --- |
| `completed` | Execution ended normally | `completed` |
| `failed` | Provider, context, step budget, or policy failure | `error` |
| `cancelled` | User cancellation or explicit stop | `aborted` |
| `uncertain` | An interrupted or otherwise unconfirmed outcome | `restored` |

`reason` distinguishes `step-budget`, `tool-terminated`, `output-limit`, provider
errors, and context failures. Successful execution defaults to
`verification: not-run`; it does not certify a code change or its acceptance
tests. `usage` carries reported usage accumulated from main-loop responses, not
a complete billing ledger for compaction and failed requests. Recovered orphan
runs have unknown usage and step counts. Legacy logs without run envelopes
remain readable and are not assigned invented outcomes.

Chat Completions requires an explicit valid `stop` or `tool_calls` terminal.
EOF and `[DONE]` alone never authorize a tool batch; a valid terminal followed
by EOF is accepted without requiring `[DONE]`. Usage-only tail frames remain
accounted. Malformed calls, refusals and output limits fail before tool dispatch.
Cancellation still wins over late responses. Stream parse errors omit raw data.
DeepSeek reasoning is accumulated separately in durable assistant messages and
replayed only to DeepSeek-compatible configuration, including after resume and
the next user turn. It is not appended to final answer content or diagnostics;
legacy messages without reasoning stay unchanged and thinking defaults do not
change. See https://api-docs.deepseek.com/guides/thinking_mode/.

`request-usage` is explicitly `scope: session-local` with `request-scope: logical-requests`: known input/output
tokens, request count, unknown request count, and token completeness. It includes
compaction and failed requests by request ID, and never substitutes zero for an
unknown invoice. Main/compaction events carry native/root run IDs; summary
fragments also carry a compaction ID and chunk index. Manual compaction without
an active run receives an independent operation ID.

`root-request-usage` is a separate `root-tree` subtotal. Each native run persists
`usage/tree-run` facts in its owning root session; child requests write
`usage/child-request` before dispatch and after settlement to that same index.
Provider admission is also recorded before launch and linked to the child's
native execution run and host-bound child agent identity on completion. The index stores identities, status and usage,
not child prompts or outputs. It uses the parent log's durable sequence and never
scans unrelated session directories. Replayed starts cannot replace terminal facts;
request IDs with source session IDs deduplicate repeated delivery. Reloading the
parent log reconstructs the same totals.

Coverage lists expected/observed sessions, pending native children and unknown
provider runs. Pending, legacy-unindexed or opaque external-provider coverage cannot
claim complete token usage, even when the known request subtotal is complete.
Independent manual compaction has its own operation identity and is excluded.
Parent-index persistence failure refuses the child's next provider dispatch; an
already sent request with a missing settlement stays unknown. Neither subtotal is
an invoice: complete cost remains null and accounting-complete remains false.

Optional runtime `max-model-requests` and `max-wall-ms` cover all logical calls
through `qi.generation`, including retries, summary fragments and inherited child
budgets. Exhaustion refuses the next call with `request-budget` or `wall-budget`;
an interrupted summary preserves the original history. These are admission
limits; the maintenance controller additionally kills the outer container at its
deadline. Its dedicated profile uses 64 requests and 35 minutes for implementation.
See [unattended maintenance](unattended-maintenance.md) for host-enforced cost
reservation and the distinction between a configured price ceiling and billing.

The Rust resident worker proxy additionally supports the explicit host environment
`QI_AGENT_RUN_WALL_MS` (positive integer milliseconds, unset by default). It starts
a monotonic timer on each observed native `agent/run/start`; duplicate starts do
not extend it and ends strictly before the deadline disarm it. Equality/late ends
cannot win the deadline race. Each start/end atomically saves a private
`<descriptor>.deadlines.json` with worker, generation, native run/session and
wall-clock `started_at_ms/deadline_at_ms` identities. Enforcement uses monotonic
time; wall timestamps are diagnostic. The proxy survives daemon restarts, so a
replacement daemon does not reset the deadline.

Expiry enters `cancelling` and dispatches cooperative root/child aborts on a
separate RPC lane, then kills the owned Babashka process
group even when a model or tool ignores cancellation. The earliest root/child
expiry retires the shared worker tree. Private socket authentication cannot block
the timer, and output from an older generation cannot arm or complete a new run.
Invalid settings stop the proxy before it starts a worker.
`QI_AGENT_RUN_CANCEL_GRACE_MS` selects 1–1000 ms (default 250) between expiry and
retirement. A blocked RPC pipe cannot stall that timer. Further mutations are
refused during cancellation; read-only snapshots fence matching outcomes as
uncertain. The proxy retains its session lease until its child has exited.

Before signalling, the proxy writes a private `<descriptor>.watchdog.json` receipt
(with the `.json` extension replaced), then records the signal result, run IDs,
generation, deadlines, cancellation request, grace, limit and `uncertain` / `not-run`. Failure to persist diagnostics is
logged and does not prevent termination. Normal recovery closes interrupted
native runs as `uncertain/restored` and does not replay them. In a replacement
generation the runtime checks the host-selected private receipt, matching worker,
older generation, session and an existing native start. It appends an explicit
`host-arbitrated` uncertain/hard-wall-timeout correction before admitting work,
even if the old worker persisted a late completed terminal. The original fact
remains in the log; the corrective end supersedes it and is not appended again.
Malformed/oversized host receipts block recovery. The exit notification
also carries `hard-wall-timeout`. This limits local execution, not remote billing
or remote side effects already dispatched. It covers native runs observed by the
Rust proxy, not direct `bb` calls or arbitrary detached processes that escape the
worker process group; tool-group guards and outer container/PID limits remain
separate. Host scheduling and storage delays can add latency to enforcement.


The default loop stops after three unchanged read results, including short cycles
in a bounded eight-batch fingerprint window, with `failed/no-progress`. The last
three call IDs, result fingerprints and evidence gap are retained. Arguments and
canonical results ignore IDs and timing. Successful sequential mutations and
consumed steering/follow-ups reset tracking; changing results do not accumulate
identical fingerprints. Explicit polling tools retain their separate finite cap
of 32 consecutive unchanged batches. Configuration can narrow these limits.

The terminal includes one `diagnostic-plan`: a read-only suggestion to inspect a
different source/revision, with the original run/root IDs, request count/limit and
deadline. This is data for inspection, never an automatic dispatch or a fresh
budget. An explicitly uncertain action stops immediately with a reconciliation-only
suggestion; it is not dispatched a second time. Cancellation still wins and
keeps its own terminal. No retry, replay, rollback or directory reset is added.
The bounded window does not identify arbitrary semantic loops or completion.

An explicit `turn.submit` with `options.continuation-of` may start a new native
run from the latest durable `failed/provider-error` or `failed/output-limit`.
The runtime checks the exact previous run ID and terminal under its admission
lock, including after reopening a session; clear, stale, cancelled, uncertain,
policy and budget outcomes are refused before dispatch. It writes an
`agent/continuation` receipt instead of appending the UI label as user content.
Existing messages and completed tool results remain in history; historical
tools are not automatically replayed. The new run uses normal budgets, trust
and approval rules. Unknown delivery still requires operation reconciliation.

Read-only batches use at most four worker futures by default, configurable with
`max-parallel-tools`. Approval stays serial, mixed sequential batches stay serial,
and durable tool results retain model order. Cancellation closes waiting slots
before their bodies can start; a non-cooperative running body can still outlive
its cancelled result.

Interrupted native tool batches are repaired before another provider request.
An existing durable result is reused, including its images; a missing result
becomes an explicit unknown outcome, never an automatic tool retry. New fsync
session logs record a dispatch barrier before middleware or the tool body. Only
these versioned logs, without load diagnostics or a matching start, can prove a
call was not dispatched. Legacy logs cannot provide that proof.

Recovery matches session, run, step, assistant event and call identity, appends
missing result/message pairs in model order, and then closes the interrupted run
as uncertain. Reopening or losing acknowledgement after a repair append does
not duplicate results. Clear retires old calls; retained checkpoint messages
reuse original provenance only when the match is unique. Conflicting ownership,
closed dangling history or unprovable checkpoint ownership blocks recovery for
reconciliation rather than rewriting history. Identical tool messages from
multiple historical batches can also make retained checkpoint ownership ambiguous.
Offline subprocess fixtures verify
that an effect followed by process exit is not executed again after reopen.

Web and TUI project the same native outcomes into one history row per run ID,
merging associated errors and retaining outcomes across snapshots and replay.
`completed` plus `not-run` reads “运行完成 · 尚未验收”; restored uncertainty reads
“结果未确认 · 需要核对”. Only explicit verification evidence can display a passed
verification label. Legacy errors without an identity remain ordinary errors.

Session response detail (`short`, `auto`, `detailed`) is persisted as
`session/preferences`, read through `session.preferences` and changed through
`session.preferences.set`. The next request's system prompt includes the selected
presentation preference, including an explicit requirement to disclose missing,
failed, partial or unknown verification. Already dispatched requests are unchanged.
Preferences survive clear and worker recovery within the same session; they do
not change tools, trust, policy, budgets, or acceptance state.

Child failures, cancellation, and uncertainty propagate to workflow nodes.
Failed/cancelled dependencies are skipped; an uncertain child suspends the
workflow as uncertain. Contradictory `completed` plus `error` is a failure.
Late results cannot overwrite a newer run or resurrect a stopped child.

## Request budgets

The context manager's `budget!` service estimates the system prompt, tool
schemas, messages, request options, and resolved attachments, with an explicit
output reserve. The selected provider or per-request provider override supplies
the context window. Provider aliases are resolved and the provider ID is pinned
for compaction and dispatch. The configured context window remains a fallback
for providers that do not declare one.

The runtime checks again after request middleware and attachment resolution.
It records `context/budget` for dispatched main-loop requests. `context.status`
uses the same estimator and reports the last dispatched budget during a run
(`basis: last-request`) and the next-request estimate while idle. It exposes
`reserve_tokens`, `input_limit`, `option_tokens`, and `fits` alongside the
existing fields. These are estimates, not provider tokenizer measurements;
provider-specific wire formatting can differ.

## Tool output pruning before automatic compaction

When the complete request exceeds the input limit and its immutable prefix
fits, a durable session can shorten previously delivered plain text from
successful tool calls. The trailing batch stays intact until a later message.
Each eligible delivery must match a unique result and assistant declaration
in a complete batch. Legacy records without this provenance, ambiguous
checkpoints, images and failures are left intact. Logs with diagnostics and
non-durable sessions bypass pruning.

Version 1 considers strings longer than 4096 UTF-16 units, retains 768 code
points at each end, and inserts an omission marker with the result ID.
The manager remeasures the request and chooses the smallest fitting prefix
of eligible results in chronological order. A durable `context/prune` event
records the selected result and message IDs, half-open UTF-16 ranges and
original UTF-8 SHA-256 hashes. Identical selections reuse the latest record.
Reopening recomputes the view from original data. Neither message history
nor checkpoints are replaced by shortened text. If pruning cannot fit, or
the provider rejects a pruned request, compaction uses the original source.
The one-recovery limit for provider overflow remains in force.

## Compaction commits

Automatic compaction keeps the latest user instruction verbatim and normally
retains a recent tail. Under budget pressure or an explicit forced compaction,
earlier completed tool batches in the same user turn can be summarized too.
Pending batches stay intact, including existing results; calls and results are
never split across the boundary. The selected historical messages are rendered
in full, including tool IDs and arguments. The checkpoint is JSON-quoted
untrusted historical data in a user-role message before the exact real user
instruction. An internal marker excludes it from user-instruction selection and
is removed before provider dispatch. It never becomes a system instruction or a
fabricated assistant response. This also avoids inventing reasoning for DeepSeek
thinking/tool requests; remaining real assistant reasoning is replayed unchanged.
Images become explicit omission markers; their original bytes remain in the
append-only history and must be recaptured when needed by the model.

`max-source-chars` (default 48000) now limits each summary request, not the
history being covered. Each fragment must fit its own request budget. A maximum
of `max-summary-calls` (default 64) bounds one compaction attempt. Oversized
messages may span fragments; UTF-16 surrogate pairs are never split.

All fragments must return complete, nonempty text. Their summaries are combined
without another truncation. The checkpoint includes `coverage` with source
character ranges, SHA-256 hashes, source message indexes, snapshot revision,
message count, and image omission metadata.
Coverage proves which text was submitted; it does not prove semantic fidelity
of an LLM summary or preserve pixel content.

Before generating, the retained instruction and pending work must fit the pinned
provider budget even with an empty summary. Before committing, the session
rechecks its snapshot and context revision, cancellation, and the
replacement's full request budget under its write lock. Failed/incomplete
summaries and oversized replacements leave the original history active.
Manual deterministic compaction returns `summary-too-large` rather than
truncating a prefix. All original message events remain recoverable.

Semantic compaction emits durable `context/compaction` facts with `started`,
`progress`, and `completed`/`failed`/`cancelled` states, native run or independent
operation identity, compaction ID, completed/total chunks and elapsed time.
They do not become model messages. Active native runs project them as
`compacting`; Web/TUI show “整理上下文 n/N” and close the progress on every outcome.
Queue injection persists `queue/consumed` with the original item ID. Web steering
is labelled “下一步引导” and acknowledges the next model-request boundary.

An unfit immutable prefix or current instruction, exhausted compaction call
limit, or unavailable safe split returns structured `code: context_unfit` with
`retryable: false`. Summary generation failure returns `reason: summary-failed`.
Provider overflow retries at most once, and only after a committed compaction.
A single long current turn can compact completed work and continue. If the exact
instruction or pending work itself cannot fit, the request still stops with a
structured budget error; it does not silently truncate either.

## Programmatic tool calling

The shipped `ptc` preset selects the [DeepSeek Harness per-call PTC contract](https://github.com/deepseek-ai/deepseek-harness/blob/2e39e70496aa02986ca6a820c5d497e816b69d7e/packages/core/tool-executor-ptc/README.md).
Only `run_code({code, description, timeoutMs?})` is directly callable. Its TypeScript SDK describes the tools in the parent session. Each program executes in a fresh QuickJS/Wasm guest in a Node process with a 64 MiB guest heap. File, process and network access go through the registered tools. The SDK supports `await tools.name(args)`, catchable `ToolCallError`, and `inspect(...values)`. Inspecting an unchanged object shows its tool-rendered text and associated images. Inspecting selected properties or a copy shows the selected data.

Root programs run serially. Independent reads submitted together may overlap (default 10). Other calls form exclusive barriers in submission order. Each subcall passes the native schema, trust, approval and execution checks. Nested events carry `parent-call-id`; model history contains the outer program result. Interruption keeps the completed effects and uses the existing durable outer-call recovery path.

The elapsed deadline defaults to 120 seconds and accepts up to 600 seconds, including tool and approval waits. Each program has a total allowance of `floor(timeoutMs * 1024 / 60000)` tool attempts. Display output is capped at 16,384 UTF-16 code units; overflow reports truncation and allows subsequent tool calls to finish. A timeout, cancellation or terminating policy denial stops further dispatch. This preset uses the fresh per-call backend; it does not expose a persistent Node REPL or per-program sandbox escalation.

## Regression checks

Read-only telemetry can be exported without starting a daemon or a schedule:

```sh
node maintenance/report-telemetry.mjs \
  --from 2026-10-14T00:00:00+08:00 --to 2026-10-15T00:00:00+08:00 \
  --timezone Asia/Singapore --session-root /absolute/workspace/.qi-agent/sessions
```

Roots are explicit and repeatable; timestamps require offsets and the interval
is `[from,to)`. Traffic is grouped by explicit `sample_kind`/`sample-kind` on a
session/event, or `--sample-kind production|fixture|ci|unclassified`; the default
is unclassified. Unlabelled historical logs are never inferred as production.
No admitted or terminal runs means `no_samples` and null rates. Missing sources,
corrupt lines, invalid timestamps, unreadable files and skipped symlinks remain
visible with `status: incomplete`. Logical requests deduplicate by session and
request ID; known token subtotals and unknown request counts remain separate,
and complete invoice totals stay null. Cross-window starts are considered when
detecting orphan terminal events; terminal coverage uses only admitted runs.

Run `bb test` for backend coverage, or `npm test` for the complete existing
typecheck, web host/UI, ACP, TUI, backend, and evaluation test suites.

`test/qi/run_outcome_test.clj` covers durable/live terminal outcomes, recovery,
child results, run identities, and workflow propagation.
`test/qi/context_integrity_test.clj` covers late constraints past 48K, complete
source coverage, failed fragments, unfit requests, model selection, middleware,
and shared UI budgets. Existing recovery tests cover stale summaries,
cancellation, tool batch integrity, and late child watchers.

## Confirmed resend of discarded follow-ups

Web uses the ordinary daemon-controlled `turn.submit` path, including workspace lease, quotas, attachment validation and turn snapshots.
The optional top-level `resend` object requires `{session_id, generation, queue_id, confirmed: true}`. Generation is the last
`session/clear` or `session/fork` event ID, or `initial`. The original message must match both durable queue facts exactly.
No run options are accepted with resend. Editing a restored draft produces an ordinary submission without this object.

The worker requires an idle, trusted session with a clean, fsync-enabled single-writer log. Under the admission and log locks it
reserves the key with `queue/resend-pending` and appends `agent/run/start` before acknowledging. Both carry the same
`run-id` and `resend` identity including the daemon request_id. The first write fences duplicate commands even after restart.
A failed write invalidates further resend on that store. An unmatched reservation requires review and is never resumed.
After a lost reply the browser reads `session.snapshot` and checks both events, including run and request IDs.
Missing or conflicting evidence cannot unlock retry. The receipt proves admission only. A process exit after start can leave
an uncertain run with no user message or provider request. No automatic replay occurs.
