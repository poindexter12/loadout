#!/usr/bin/env node
'use strict';

/**
 * quartermaster's one SessionStart entrypoint (US-10, SQ-480).
 *
 * hooks.json used to register five SessionStart node processes. Every process start pays node boot plus
 * whatever the machine's endpoint scanner charges per exec, and SQ-478 measured that cost stalling whole
 * session starts. This entrypoint runs the context-producing handlers in-process instead, in one node
 * process, and keeps their output contracts:
 *
 * - matcher semantics: the registration matches `startup|resume`; the startup-only handlers (permission
 *   auto-allowlist, capability charter and resupply nudge) branch on the payload's `source` here, exactly as
 *   the former `startup` matcher did. A payload without `source` counts as startup, as the handlers always
 *   treated it.
 * - output: every handler's additionalContext is joined into one SessionStart additionalContext, and every
 *   systemMessage into one systemMessage. Nothing is written when no handler has anything to say.
 * - isolation: a handler that throws loses only its own output.
 *
 * The marketplace freshness cache produces no context, so it never runs here: a stale cache starts a
 * detached single-flight refresh and this process returns without waiting on the network.
 *
 * Handlers are synchronous probes, so they cannot be preempted. Instead, once SOFT_DEADLINE_MS has passed,
 * the remaining handlers are skipped and whatever was already gathered is still emitted, so one slow probe
 * cannot cost the whole event its output to the hooks.json timeout.
 */

const fs = require('node:fs');

const SOURCES = Object.freeze({ STARTUP: 'startup', RESUME: 'resume' });
const STARTUP_ONLY = Object.freeze([SOURCES.STARTUP]);
const STARTUP_OR_RESUME = Object.freeze([SOURCES.STARTUP, SOURCES.RESUME]);
const SOFT_DEADLINE_MS = 5_000;

function readStdin() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function sourceOf(input) {
  return typeof input?.source === 'string' && input.source ? input.source : SOURCES.STARTUP;
}

/** Reads a handler's own SessionStart stdout JSON back into its context and system message. */
function fromHookJson(text) {
  if (!text) return null;
  const output = JSON.parse(text);
  return {
    context: output.hookSpecificOutput?.additionalContext || '',
    systemMessage: output.systemMessage || '',
  };
}

/**
 * The session-start-freshness.js hook's output, built from that module's exported functions in the same
 * order its main() builds it. session-start-freshness.js stays runnable on its own; the entrypoint test
 * pins this composition to that script's stdout so the two cannot drift.
 */
function freshnessOutput(input) {
  const freshness = require('./session-start-freshness.js');
  const { reportLoadedPluginVersion } = require('./freshness-helpers.js');
  const loadedVersion = freshness.loadedPluginVersion();
  reportLoadedPluginVersion(input, 'quartermaster@loadout', loadedVersion);
  const result = freshness.audit({ currentProject: input.cwd, projectOnly: true });
  const shown = freshness.findingText(result.projectProblems).slice(0, 3);
  const extra = result.projectProblems.length > shown.length ? `; +${result.projectProblems.length - shown.length} more` : '';
  const context = [
    shown.length ? `Loadout project health: ${shown.join('; ')}${extra}.` : '',
    ...result.staleProcesses.map((process) => `Stale worktree process: pid ${process.pid}, started ${process.startTime || 'unknown'}, path ${process.stalePath}`),
  ].filter(Boolean).join('\n');
  const systemMessage = [
    freshness.systemMessage({ instances: result.projectInstances, updates: result.projectUpdates }, loadedVersion),
    freshness.userActionNotice(result.projectProblems),
  ].filter(Boolean).join(' ');
  return { context, systemMessage };
}

const HANDLERS = Object.freeze([
  {
    name: 'marketplace-freshness-cache',
    sources: STARTUP_OR_RESUME,
    run: () => {
      require('./marketplace-freshness-cache.js').refreshInBackground();
      return null;
    },
  },
  {
    name: 'auto-allowlist',
    sources: STARTUP_ONLY,
    run: async (input) => ({ context: await require('./session-start-auto-allowlist.js').allowlistContext(input) }),
  },
  {
    name: 'nudge',
    sources: STARTUP_ONLY,
    run: (input) => ({ context: require('./session-start-nudge.js').nudgeContext(input) }),
  },
  {
    name: 'billing-path-check',
    sources: STARTUP_OR_RESUME,
    run: (input) => fromHookJson(require('./billing-path-check.js').buildWarning(input)),
  },
  {
    name: 'freshness',
    sources: STARTUP_OR_RESUME,
    run: freshnessOutput,
  },
]);

function combineOutputs(results) {
  const context = results.map((result) => (result?.context || '').trim()).filter(Boolean).join('\n\n');
  const systemMessage = results.map((result) => (result?.systemMessage || '').trim()).filter(Boolean).join(' ');
  if (!context && !systemMessage) return '';
  const output = {};
  if (context) output.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: context };
  if (systemMessage) output.systemMessage = systemMessage;
  return JSON.stringify(output);
}

/**
 * Runs every handler whose sources include the payload's source, in order, and returns the combined
 * SessionStart stdout ('' for none). `options.handlers`, `options.now` and `options.softDeadlineMs` exist
 * for tests.
 */
async function sessionStartOutput(input = {}, options = {}) {
  const handlers = options.handlers || HANDLERS;
  const now = options.now || Date.now;
  const softDeadlineMs = options.softDeadlineMs ?? SOFT_DEADLINE_MS;
  const source = sourceOf(input);
  const started = now();
  const results = [];
  for (const handler of handlers) {
    if (!handler.sources.includes(source)) continue;
    if (now() - started >= softDeadlineMs) break;
    try {
      results.push(await handler.run(input));
    } catch {
      // One handler's failure must not cost the session the other handlers' context.
    }
  }
  return combineOutputs(results);
}

async function main() {
  const output = await sessionStartOutput(readStdin());
  if (output) process.stdout.write(output);
}

if (require.main === module) main().catch(() => {});

module.exports = {
  HANDLERS,
  SOFT_DEADLINE_MS,
  SOURCES,
  combineOutputs,
  freshnessOutput,
  fromHookJson,
  sessionStartOutput,
  sourceOf,
};
