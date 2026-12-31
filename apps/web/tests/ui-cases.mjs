// Reviewed UI case catalog. IDs and assertion names are part of acceptance.
export const composerSpecs = [
  { id: 'composer-first-rejection', width: 1250, height: 810, assertions: [
    'first rejection recovers text and original attachment in its source only', 'reopening a pending turn releases only its own lock',
    'newer draft requires confirmation before replacement', 'no implicit upload or resubmission',
  ] },
  { id: 'composer-scoped-drafts', width: 1250, height: 810, assertions: [
    'ordinary text and attachments stay together', 'namesake sessions have independent editors', 'navigation does not submit',
  ] },
  { id: 'composer-dispatch-guard', width: 1250, height: 810, assertions: [
    'approval during trust blocks dispatch and preserves input', 'phase changes cannot convert an in-flight send',
    'a pending approval blocks an explicit retry after its status check',
  ] },
  { id: 'composer-first-snapshot', width: 1250, height: 810, assertions: [
    'new worker approval is visible before sending', 'draft is retained in the opened session', 'no approval or turn sent',
  ] },
  { id: 'composer-unknown-admission', width: 1250, height: 810, assertions: [
    'missing, null and empty receipts keep the original journal', 'reload and malformed completion never resubmit',
    'only fresh manual retry reuses the exact frozen operation',
  ] },
  ...['504', 'missing-result'].flatMap(turnReceipt => ['open-failed', 'reply-first', 'switched', 'namesake'].map(navigation => ({
    id: `composer-${turnReceipt}-${navigation}`, width: 1250, height: 810, turnReceipt, navigation,
    assertions: ['original command, message and attachment stay journaled', 'one upload and one submit without reopening the source',
      ...(navigation === 'switched' || navigation === 'namesake'
        ? ['destination draft stays editable and sendable without a foreign lock']
        : ['failed open keeps the source locked with a new draft', 'manual check uses the original scoped command without replay'])],
  }))),
  { id: 'runtime-context-idle', width: 1250, height: 810, assertions: [
    'idle fill cannot cancel a message refresh', 'late idle fill cannot replace a message refresh',
  ] },
  { id: 'progressive-empty-workspace', width: 1250, height: 810, assertions: [
    'explicit empty workspace opens no session', 'omitted and valid workspaces resolve normally', 'no creation or submission',
  ] },
  { id: 'provider-reload-workspaces', width: 1280, height: 840, assertions: [
    'reload preserves the failed workspace and session', 'pending report survives switching same-ID workspaces',
    'successes and warnings stay distinct across projects', 'ambiguous legacy failures remain visible without dispatch',
    'retry does not open, create, submit or save again',
  ] },
  { id: 'runtime-context-order', width: 1250, height: 810, assertions: [
    'new context arrives while previous read is delayed', 'old response cannot replace newer context',
    'stale view remains detached after reopening', 'one scoped stream remains active',
  ] },
  { id: 'progressive-draft-mode', width: 1250, height: 820, assertions: [
    'draft mode works with either request order', 'discovered mode survives a concurrent draft reset',
    'draft input and send stay usable without creating a session',
  ] },
  { id: 'progressive-routing', width: 1360, height: 840, assertions: [
    'metadata and selected catalog first', 'skeleton never opens a provisional draft', 'existing session works before presets',
    'search updates across slow and failed projects', 'independent retry preserves draft', 'history ignores superseded catalogs',
    'no implicit submission or session creation',
  ] },
  { id: 'progressive-retry-mobile', width: 390, height: 844, assertions: [
    'persistent bootstrap failure', 'current catalog and open retry independently', 'preset failure does not block existing sessions',
    'draft waits for a valid mode', 'no replay on retry', 'no horizontal overflow',
  ] },
  { id: 'progressive-ten-projects', width: 1280, height: 810, assertions: [
    'ten scoped lists requested', 'input receives text before slow catalog', 'failed catalog isolated', 'no implicit writes',
  ] },
  { id: 'composer-retry-recovery', width: 1250, height: 810, assertions: [
    'reload checks before replay', 'retry preserves command and attachment IDs', 'rejection unlocks and restores the original draft',
    'other sessions stay empty', 'lost retry remains locked until reconciled', 'late rejection stays with the source session',
    'an unrelated draft is never silently overwritten',
  ] },
  { id: 'mcp-import-selection', width: 1250, height: 760, trust: 'allow', mcp: true },
  ...[1440, 390].map(width => ({ id: `sidebar-projects-${width}`, width, height: 844, assertions: [
    'all project groups visible together', 'same-name session opens in its own project',
    'cross-project history restores selection', 'search finds sessions across projects',
    'empty project opens its own draft with the remembered model', 'session actions clear the timestamp',
    'navigation does not submit or create a session',
    ...(width === 1440 ? ['one active row and menu for duplicate session IDs', 'live title stays in its project',
      'opens carry workspace and mismatched responses are rejected'] : []),
  ] })),
  { id: 'remember-provider-model', width: 1250, height: 760, trust: 'allow', assertions: [
    'provider distinguishes same-name models', 'rejected switch keeps selection and reload respects the existing session',
    'fresh draft uses remembered model before first submission', 'draft retry uses the latest choice',
    'reopened draft keeps its choice through provider request completion before close',
    'removed model falls back without selecting it',
    'trust and model selection precede first send', 'submission completes while catalog is pending',
    'catalog failure is separate and never resubmits or restores the message',
  ] },
  { id: 'trusted-stats-1440', width: 1440, height: 900, trust: 'allow', stats: true },
  { id: 'trusted-stats-320', width: 320, height: 844, trust: 'allow', stats: true },
  { id: 'trusted-stats-light', width: 1440, height: 900, trust: 'allow', stats: true, theme: 'light' },
  { id: 'trusted-unknown-stats-320', width: 320, height: 844, trust: 'allow', stats: 'unknown' },
  { id: 'trusted-empty-1250x760', width: 1250, height: 760, trust: 'allow' },
  { id: 'trusted-empty-1280x840', width: 1280, height: 840, trust: 'allow' },
  { id: 'restricted-empty-1024x600', width: 1024, height: 600, trust: 'deny' },
  { id: 'trusted-empty-minimum', width: 360, height: 480, trust: 'allow' },
  { id: 'trusted-running-900x600', width: 900, height: 600, trust: 'allow', phase: 'model' },
  { id: 'trusted-long-minimum', width: 900, height: 480, trust: 'allow', long: true },
  { id: 'trusted-long-phone', width: 390, height: 844, trust: 'allow', long: true },
  { id: 'trusted-pending-900x600', width: 900, height: 600, trust: 'allow', phase: 'tool', approval: true },
  { id: 'trusted-resize-1280to480', width: 1280, height: 840, trust: 'allow', long: true, resize: true },
  { id: 'trusted-height-only', width: 900, height: 840, trust: 'allow', long: true, resize: true },
  { id: 'trusted-running-expand', width: 900, height: 480, trust: 'allow', long: true, phase: 'model', expand: true },
  ...['empty', 'deepseek', 'other', 'changed'].map(setup => ({ id: `composer-first-model-${setup}`,
    width: setup === 'empty' ? 320 : 1280, height: 840, setup, assertions: [
      'first screen is usable without creating a session', 'no horizontal overflow',
      ...(setup === 'empty' ? ['setup and cancel keep text and attachment', 'save refreshes the draft without sending']
        : ['configured model is visible without a setup dialog', 'settings are reachable from the model menu']),
      ...(setup === 'changed' ? ['missing selection cannot send to a different provider']
        : ['live provider identity selected before one submit', 'lost receipt is checked without replay']),
    ] })),
  { id: 'composer-provider-offline', width: 390, height: 844, assertions: [
    'directory failure offers read-only retry', 'retry and settings reopen keep the draft without creating a session',
    'configured alternatives can be selected before sending',
  ] },
  { id: 'composer-provider-repair', width: 390, height: 844, assertions: [
    'latest provider failure links to models', 'saving credentials does not retry or discard a newer draft',
    'explicit continuation uses the failed run once and keeps the draft',
  ] },
];

export const composerAssertions = [
  "main and session stay inside viewport",
  "composer has at least 28px below card",
  "summary is fully visible with bottom inset",
  "composer wrap stays in viewport",
  "footer fully inside card",
  "all footer buttons in viewport",
  "trusted notice in permission menu; restricted notice above card",
  "context below card and absent during activity",
  "session statistics use durable records",
  "statistics keyboard details and focus return",
  "trust review remains reachable without mutation",
  "no horizontal page overflow",
  "empty placeholder cannot create scrollbar",
  "long drafts remain scrollable",
  "approval retained",
  "no mutation"
];

const common = ['no horizontal overflow', 'no runtime mutation'];
const density = ['all replies retained once', 'all seven calls accessible once', 'dense tool rows', 'bounded process panels', 'keyboard disclosure', 'tool details retained on group reopen'];
export const transcriptSpecs = [
  { id: 'transcript-paged-recovery', width: 1280, height: 900, mode: 'standard', kind: 'paged-recovery',
    assertions: ['discard restores across boundary', 'resend needs both facts', 'lost job stays unknown', 'clear retires actions', ...common] },
  { id: 'transcript-resend-320', width: 320, height: 900, mode: 'standard', kind: 'resend',
    assertions: ['only discarded follow-up eligible', 'cancel preserves draft', 'orphan disables resend',
      'accepted run survives reload', 'live clear archives only the old operation', ...common] },
  { id: 'transcript-draft-recovery', width: 1280, height: 1000, mode: 'standard', kind: 'draft',
    assertions: ['only discarded after reload', 'invalid attachment blocks', 'replacement requires consent',
      'double click restores once', 'late events stay retired', 'restored text stays in session', 'late validation cannot cross sessions', ...common] },
  { id: 'transcript-interruption-320', width: 320, height: 900, mode: 'standard', kind: 'interruption',
    assertions: ['receipts survive two reloads', 'original evidence accessible', 'run starts on previous page', 'receipt cut keeps both checks',
      'originals fetched by exact generation and sequence', 'only model failure continues', ...common] },
  { id: 'transcript-instruction-changes', width: 390, height: 844, mode: 'verbose', kind: 'instructions',
    assertions: ['step two live', 'same after reset', 'same across pages', 'no credential text', 'legacy gap', ...common] },
  { id: 'transcript-session-review', width: 1200, height: 800, mode: 'compact', kind: 'review',
    assertions: ['offline status', 'empty after refresh', 'explicit search', 'early message visible', ...common] },
  { id: 'transcript-history-anchor', width: 1100, height: 800, mode: 'verbose', kind: 'history',
    assertions: ['bounded first screen', 'cursor requested', 'stable anchor', ...common] },
  { id: 'transcript-git-review-320', width: 320, height: 900, kind: 'git',
    assertions: ['two commit selectors', 'patch visible', 'progress scoped to pair', 'pagination and binary', 'candidate identity', 'manual line discussion', 'missing objects and revoked', ...common] },
  { id: 'transcript-session-controls', width: 1250, height: 900, kind: 'controls',
    assertions: ['bounded text output', 'stop confirmed once', 'direct child only', 'lost reply reconciled', 'no horizontal overflow', 'no unrelated mutation'] },
  { id: 'transcript-background-jobs', width: 1440, height: 900, kind: 'jobs', live: true,
    assertions: ['only background jobs', 'terminal receipts retained', 'commands hidden', ...common] },
  ...[1440, 320].flatMap(width => [false, true].map(live => ({
    id: `transcript-command-summary-${live ? 'live' : 'history'}-${width}`, width, height: 1000,
    mode: live ? 'detailed' : 'standard', kind: 'summary', live,
    assertions: ['natural language summaries', 'no raw command in collapsed rows or tooltips',
      'legacy command has neutral fallback', 'raw output hidden until disclosure',
      'keyboard reveals exact command and output', 'collapse hides raw details',
      'summaries survive reload', ...common],
  }))),
  ...[1440, 390, 320].flatMap(width => ['compact', 'standard', 'detailed', 'verbose'].map(mode => ({
    id: `transcript-${mode}-${width}`, width, height: 1000, mode, kind: 'density', assertions: [...density, ...common],
  }))),
  { id: 'transcript-default-live', width: 1440, height: 1000, kind: 'default',
    assertions: ['default detailed', 'live process flat', 'all seven calls accessible once', ...common] },
  { id: 'transcript-failure-recovery-320', width: 320, height: 844, mode: 'standard', kind: 'failure',
    assertions: ['failure retained in turn', 'failure retained in group', 'failed command visible', 'failed raw output in details', 'all eight calls accessible once', 'success does not erase failure', ...common] },
  { id: 'transcript-focus-settlement', width: 390, height: 844, mode: 'detailed', kind: 'focus',
    assertions: ['focused control survives settlement', 'outer collapse resets details', 'group header keeps focus', 'reopened details accessible', ...common] },
  { id: 'transcript-scroll-cap-320', width: 320, height: 600, mode: 'standard', kind: 'scroll',
    assertions: ['overflowing group is scrollable', 'panel capped at half viewport', 'last tool reachable', ...common] },
];

// Keep the original reload and clear flows as separate regression cases.
function extendTranscript(id, extra) {
  const spec = transcriptSpecs.find(row => row.id === id);
  return { ...spec, id: 'opt3-' + id, assertions: [...spec.assertions, ...extra] };
}
transcriptSpecs.push(
  extendTranscript('transcript-interruption-320', ['failure offers model settings in its recovery area']),
  extendTranscript('transcript-default-live', [
    'durable answer replaces preview before the terminal', 'next step can stream the same text',
  ]),
);

export const suites = {
  composer: { script: 'composer-browser.mjs', specs: composerSpecs.map(spec => ({ ...spec, assertions: spec.mcp ? [...composerAssertions, "local MCP preview", "explicit MCP exposure and revoke", "incremental MCP preserves selection"] : spec.assertions || composerAssertions })) },
  transcript: { script: 'transcript-browser.mjs', specs: transcriptSpecs },
};
