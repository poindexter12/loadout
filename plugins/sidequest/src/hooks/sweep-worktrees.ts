#!/usr/bin/env node
// SessionStart and SessionEnd spawn this worker detached and do not wait for it (SQ-386,
// SQ-405), so store maintenance cannot make Claude discard a hook's briefing. Its notices
// go to a report the next session start drains.
import { isSubagent, stringField, type HookInput } from './shared/input.js';
import { runtimeModule } from './shared/paths.js';
import { sweepWorktrees } from './shared/worktree-sweep.js';
import { installSweepWorkerBudget, writeReport } from './shared/sweep-handoff.js';

// Before anything opens the board: a bounded lock budget instead of the server's 15s x 3.
installSweepWorkerBudget();
// SQ-485: the sweep never blocks on model-gateway: its board open skips the routing seed refresh and discovery
// spawns no synchronous probe (see deferGatewayProbes in shared/sqlite-budget.ts). Set here, in the worker's own
// entrypoint, and not inside installSweepWorkerBudget: that helper is exported and called in-process elsewhere, and
// this flag is process-global, so setting it there leaked into its caller. A test process that called it then
// opened its fixture board without the seed refresh, so it had no dispatch pins and the worker's agent sync wrote
// nothing to report (the SQ-485 rework: session-start.test.ts "the sweep reports on the next start").
Reflect.set(globalThis, Symbol.for('sidequest.defer-gateway-probes'), true);

interface Store {
  sweepStaleClaims: (options: { source: string }) => unknown;
  reconcileLaunchedDispatches: (sessionId: string, options: { source: string }) => unknown;
  listProjects: (options: { all: boolean }) => Array<{ slug: string }>;
}

interface SyncResult {
  written: number;
}

interface AgentSync {
  RESTART_NOTICE: string;
  cleanupNativeAgents: (options: { staleBefore: number }) => unknown;
  syncExecAgentsIfChanged: (prefs?: unknown, options?: unknown) => SyncResult;
}

function argument(name: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? String(process.argv[index + 1] || '') : '';
}

function releasedClaimNotices(result: unknown): string[] {
  if (!result || typeof result !== 'object' || !('released' in result) || !Array.isArray(result.released)) return [];
  return result.released.flatMap((released) => {
    if (!released || typeof released !== 'object' || !('ref' in released)) return [];
    const ref = String(released.ref || '').trim();
    if (!ref) return [];
    const kind = 'kind' in released ? String(released.kind || '').trim() : '';
    return [`sidequest: released ${kind || 'stale'} claim ${ref}.`];
  });
}

function migrateLegacyExecAgentNotices(): string[] {
  try {
    const store = require(runtimeModule('store')) as Store;
    const sync = require(runtimeModule('agentsync')) as AgentSync;
    const sweepResult = store.sweepStaleClaims({ source: 'session-start' });
    sync.cleanupNativeAgents({ staleBefore: Date.now() - 6 * 60 * 60 * 1000 });
    const syncResult = sync.syncExecAgentsIfChanged();
    return [
      ...releasedClaimNotices(sweepResult),
      syncResult.written > 0 ? sync.RESTART_NOTICE : '',
    ].filter(Boolean);
  } catch (_) {
    return [];
  }
}

// SQ-220: a launched-but-unbound attempt is lost only when the host process that launched it
// restarted. Compaction, /clear, and any subagent's own SessionStart share the orchestrator's
// session id while that process, and every background executor it launched, is still alive, so
// those starts must never fail a live launch. A start that names no source is not proof either.
function sessionStartIsHostRestart(data: HookInput): boolean {
  if (isSubagent(data)) return false;
  const source = stringField(data, 'source').trim().toLowerCase();
  return source === 'startup' || source === 'resume';
}

function lostLaunchNotices(data: HookInput): string[] {
  if (!sessionStartIsHostRestart(data)) return [];
  try {
    const sessionId = stringField(data, 'session_id', 'sessionId') || process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || '';
    const store = require(runtimeModule('store')) as Store;
    const result = store.reconcileLaunchedDispatches(sessionId, { source: 'session-start' });
    if (!result || typeof result !== 'object' || !('reconciled' in result) || !Array.isArray(result.reconciled)) return [];
    const reconciled = result.reconciled.map((ref) => String(ref || '').trim()).filter(Boolean);
    return reconciled.length ? [`sidequest: ${reconciled.join(', ')} launched but never claimed. Re-dispatch and spawn the returned spec.`] : [];
  } catch (_) {
    return [];
  }
}

function questionLogRetentionNotices(): string[] {
  try {
    const store = require(runtimeModule('store')) as Store;
    const questionLog = require(runtimeModule('store/question-log')) as typeof import('../lib/store/question-log.js');
    const removed = store.listProjects({ all: true }).flatMap(({ slug }) => {
      const result = questionLog.pruneQuestionLog(questionLog.questionLogDir(slug));
      if (!result.ok) return [`sidequest: question log retention for ${slug} skipped: ${result.message}`];
      const count = result.removedSegments.length + result.removedIndexes.length + result.removedBodies.length;
      return count ? [`sidequest: question log retention for ${slug} removed ${count} expired file${count === 1 ? '' : 's'}.`] : [];
    });
    return removed;
  } catch (_) {
    return [];
  }
}

async function sessionStartMaintenance(data: HookInput): Promise<string[]> {
  const notices = [
    ...migrateLegacyExecAgentNotices(),
    ...lostLaunchNotices(data),
    ...questionLogRetentionNotices(),
  ];
  try {
    notices.push(...await sweepWorktrees(data, true));
  } catch (error: unknown) {
    notices.push(`sidequest: worktree sweep failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return notices;
}

async function main(): Promise<void> {
  const cwd = argument('cwd') || process.cwd();
  const notices = await sessionStartMaintenance({
    cwd,
    session_id: argument('session'),
    source: argument('source'),
    ...(argument('subagent') === '1' ? { agent_id: 'subagent' } : {}),
  });
  writeReport(cwd, notices);
}

main().catch((error: unknown) => {
  writeReport(argument('cwd') || process.cwd(), [
    `sidequest: session-start maintenance failed: ${error instanceof Error ? error.message : String(error)}`,
  ]);
});
