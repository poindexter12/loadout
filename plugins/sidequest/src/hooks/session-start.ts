#!/usr/bin/env node
import './shared/sqlite-budget.js';
import fs from 'node:fs';
import path from 'node:path';
import { readStdin, stringField, type HookInput } from './shared/input.js';
import { writeContext } from './shared/output.js';
import { pluginRoot, runtimeModule } from './shared/paths.js';
import { initializeCompactionState, isPrimarySession, isReplacementCompaction } from './shared/compaction.js';
import { runSweep } from './shared/sweep-handoff.js';
import { runAuditHandoff } from './shared/audit-handoff.js';
import { registerSweepSession } from './shared/worktree-sweep.js';
import { ensureBreadcrumbDetached } from './shared/registry-breadcrumb.js';
import { projectSlugFor, questionSummaryLine, routedOpenQuestions } from './shared/questions.js';
import { diagnosticWorktreeWarning } from './diagnostic-worktree-warning.js';
import { reportLoadedSidequestVersion, sidequestReloadWarning } from '../lib/plugin-freshness.js';

const MAX_SESSION_CONTEXT_BYTES = 4 * 1024;
const MAX_WORKFORCE_BYTES = 800;
const MAX_WORKFORCE_DESCRIPTION = 90;

interface Category {
  id: string;
  description?: string;
}

interface LifecycleTicket {
  archived?: boolean;
  claimLive?: boolean;
  dispatch?: { terminalAt?: string | null } | null;
  project?: string;
  status?: string;
  submission?: { commit?: string; integratedAt?: string | null } | null;
}

interface RegisteredProject {
  name: string;
  path: string;
}

interface Store {
  nearestRepoRoot: (start: string) => string;
  findProject: (start: string) => { ok: boolean; slug?: string };
  listProjects: (options: { all: boolean }) => RegisteredProject[];
  getCategories: (options: { project?: string; includeDisabled: boolean }) => Category[];
  resolveCategoryRoute: (category: Category) => { model: string; effort: string; exec?: unknown };
  projectDispatchAdmission: (slug: string) => { status: string };
  sweepStaleClaims: (options: { source: string }) => unknown;
  reconcileLaunchedDispatches: (sessionId: string, options: { source: string }) => { reconciled?: string[] } | null;
  worktreeGcTickets: () => LifecycleTicket[];
}

function truncateText(value: unknown, max: number): string {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : text.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

function workforceSection(): string {
  try {
    const store = require(runtimeModule('store')) as Store;
    const start = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const found = store.findProject(store.nearestRepoRoot(start));
    const project = found.ok && found.slug ? found.slug : '';
    if (!project || store.projectDispatchAdmission(project).status !== 'routed') return '';
    const header = 'YOUR EXECUTORS — delegate work AND investigation to them:';
    const entries = store.getCategories({ project, includeDisabled: false }).map((category) => {
      const route = store.resolveCategoryRoute(category);
      return {
        id: String(category.id || '').trim(),
        route: `(${route.model}·${route.effort})`,
        description: truncateText(category.description, MAX_WORKFORCE_DESCRIPTION),
        usable: Boolean(route.exec),
      };
    }).filter((entry) => entry.usable);
    const priority = new Set(['codebase-exploration', 'debugging', 'spike-investigation', 'source-lookup', 'evidence-research', 'visual-evaluation']);
    const preferred = [...entries.filter((entry) => priority.has(entry.id)), ...entries.filter((entry) => !priority.has(entry.id))];
    const bytesFor = (lines: string[]) => Buffer.byteLength([header, ...lines].join('\n'));
    const base = preferred.map((entry) => `${entry.id} — ${entry.route}`);
    if (bytesFor(base) > MAX_WORKFORCE_BYTES) {
      const bounded: string[] = [];
      for (let index = 0; index < base.length; index += 1) {
        const line = base[index] || '';
        const truncation = `… ${base.length - index} more enabled categories.`;
        if (bytesFor([...bounded, line, truncation]) > MAX_WORKFORCE_BYTES) return [header, ...bounded, truncation].join('\n');
        bounded.push(line);
      }
    }
    const descriptions = new Map<string, string>();
    for (const entry of preferred) {
      if (!entry.description) continue;
      descriptions.set(entry.id, entry.description);
      const lines = preferred.map((candidate) => `${candidate.id} — ${descriptions.get(candidate.id) ? descriptions.get(candidate.id) + ' ' : ''}${candidate.route}`);
      if (bytesFor(lines) > MAX_WORKFORCE_BYTES) descriptions.delete(entry.id);
    }
    return [header, ...preferred.map((entry) => `${entry.id} — ${descriptions.get(entry.id) || 'enabled'} ${entry.route}`)].join('\n');
  } catch (_) {
    return '';
  }
}

function truncateUtf8(value: string, maxBytes: number): string {
  let result = '';
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

function withWorkforce(context: string): string {
  const section = workforceSection();
  if (!section) return truncateUtf8(context, MAX_SESSION_CONTEXT_BYTES);
  const contextBytes = MAX_SESSION_CONTEXT_BYTES - Buffer.byteLength(section) - 1;
  return `${truncateUtf8(context, Math.max(0, contextBytes))}\n${section}`;
}


function nudgeOff(): boolean {
  const value = String(process.env.SIDEQUEST_NUDGE || '').trim().toLowerCase();
  return value === 'off' || value === '0' || value === 'false' || value === 'no';
}

function checkpointingGuidance(data: HookInput): string {
  const model = stringField(data, 'model').toLowerCase();
  const tier = model.includes('haiku') ? 'Haiku' : model.includes('sonnet') ? 'Sonnet' : '';
  if (!tier) return '';
  return ` CHECKPOINT MODE (${tier}): proceed on cheap reversible config and route edits; ask before irreversible spend, deletion, or an incomplete-evidence judgment.`;
}

function dispatchAdmissionStatus(data: HookInput): string {
  try {
    const store = require(runtimeModule('store')) as Store;
    const start = stringField(data, 'cwd', 'project_dir', 'projectDir') || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const found = store.findProject(store.nearestRepoRoot(start));
    return found.ok && found.slug ? store.projectDispatchAdmission(found.slug).status : 'no-project';
  } catch (_) {
    return 'no-project';
  }
}

function upstreamDefectDestination(): string {
  try {
    const store = require(runtimeModule('store')) as Store;
    const project = store.listProjects({ all: true }).find((candidate) => {
      const root = String(candidate.path || '').trim();
      return root && fs.existsSync(path.join(root, 'plugins', 'sidequest', '.claude-plugin', 'plugin.json'));
    });
    if (project) return `Offer to file it as a ticket on the ${project.name} board on this machine (the Loadout working copy), not via the Anthropic feedback tool.`;
  } catch (_) {}
  return 'Offer to file it as a GitHub issue on poindexter12/loadout, not via the Anthropic feedback tool. Any GitHub body, comment, reply, or closure note you author must stand alone: summarize a sanitized reproduction, relevant findings, and version with public issue, PR, commit, or release links; omit local SQ-/US- IDs, board slugs, local-only paths, and board-only references. Preserve reporter text unless authorized to edit it; do not strip diagnostic error text or hand-edit historical changelogs or generated release history.';
}

function hasMidWaveBoard(data: HookInput): boolean {
  if (process.env.SIDEQUEST_AGENT) return false;
  const source = stringField(data, 'source');
  if (source !== 'startup' && source !== 'resume') return false;
  try {
    const store = require(runtimeModule('store')) as Store;
    const start = stringField(data, 'cwd', 'project_dir', 'projectDir') || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const found = store.findProject(store.nearestRepoRoot(start));
    if (!found.ok || !found.slug) return false;
    return store.worktreeGcTickets().some((ticket) => ticket.project === found.slug
      && !ticket.archived
      && ticket.status !== 'done'
      && (Boolean(ticket.submission?.commit && !ticket.submission.integratedAt)
        || Boolean(ticket.claimLive && ticket.dispatch && !ticket.dispatch.terminalAt)));
  } catch (_) {
    return false;
  }
}

// US-8 Q6: one line naming the open user questions routed to this session. A resumed or compacted
// session keeps its id, so it sees its own; a new session sees orphans (owner ended, or unsurfaced for
// ten minutes). Reads the question log, never the board lock, and stays short because it rides ahead
// of the briefing inside the same 4 KiB budget.
function openQuestionLine(data: HookInput, sessionId: string): string {
  if (process.env.SIDEQUEST_AGENT || !sessionId || !isPrimarySession(data)) return '';
  try {
    const store = require(runtimeModule('store')) as Store;
    const slug = projectSlugFor(stringField(data, 'cwd', 'project_dir', 'projectDir') || process.env.CLAUDE_PROJECT_DIR || process.cwd(), store);
    return slug ? questionSummaryLine(routedOpenQuestions(slug, sessionId), 300) : '';
  } catch (_) {
    return '';
  }
}

function emit(context: string, notice: string, initialUserMessage = ''): void {
  const output = notice ? `${notice}\n${context}` : context;
  writeContext('SessionStart', withWorkforce(output), initialUserMessage);
}

async function main(): Promise<void> {
  // SQ-485: the registry breadcrumb used to be a second SessionStart node process (registry-writer.js). It adds no
  // context, so it is checked here and, only when stale, written by a detached single-flight child. Before stdin, so
  // a start with an unreadable payload still keeps the breadcrumb current, as the separate hook did.
  try { ensureBreadcrumbDetached(); } catch (_) {}
  const data = readStdin();
  if (!data) return;
  const sessionId = stringField(data, 'session_id', 'sessionId') || process.env.CLAUDE_CODE_SESSION_ID || '';
  if (isPrimarySession(data)) {
    initializeCompactionState(sessionId, data.transcript_path || data.transcriptPath);
  }

  reportLoadedSidequestVersion(data, { pluginRoot: pluginRoot() });
  const freshnessNotice = sidequestReloadWarning(stringField(data, 'cwd', 'project_dir', 'projectDir') || process.env.CLAUDE_PROJECT_DIR || process.cwd(), { pluginRoot: pluginRoot() });
  registerSweepSession(data);
  let sweepNotices: string[] = [];
  let auditNotices: string[] = [];
  // SQ-405: runSweep only spawns the detached worker and returns what earlier sweeps left;
  // it waits on this start's sweep only under an explicit SIDEQUEST_SWEEP_DEADLINE_MS.
  [sweepNotices, auditNotices] = await Promise.all([
    runSweep(data).catch((error: unknown) => [`sidequest: worktree sweep failed: ${error instanceof Error ? error.message : String(error)}`]),
    runAuditHandoff(data).catch(() => []),
  ]);
  const source = stringField(data, 'source');
  const restartNotice = [
    openQuestionLine(data, sessionId),
    freshnessNotice,
    source === 'compact' || source === 'resume' ? '' : diagnosticWorktreeWarning(data),
    ...sweepNotices,
    ...auditNotices,
  ].filter(Boolean).join('\n');

  if (nudgeOff()) return;
  const cli = `node "${pluginRoot()}/bin/sidequest.js"`;
  const watch = `Arm a persistent Monitor running ${cli} watch --project <path>; ticket alerts default to dispatches prepared by this session plus unowned and terminal tickets, while failed GitHub CI runs stay project-wide. Use --all for project-wide ticket alerts. Skip it if Monitor is unavailable.`;
  const dispatchAdmission = dispatchAdmissionStatus(data);
  const boardAuthorization = dispatchAdmission === 'routed'
    ? 'Quick edits at a named or known location, one-line fixes, operational requests, and direct questions stay inline and do not load user-story. For work beyond a small task, load the user-story skill before ticketing or dispatching; do not plan it inline. A usable Sidequest project route authorizes the ROUTE, not the MANDATE: wanted work goes to a ticket and a dispatched executor, not inline, and you need not ask. Before filing, name who asked and what breaks if nobody does it; if you only noticed it, report it and file nothing. For independent per-item work, shard implementation and read-only investigation tickets, then dispatch each wave concurrently; isolated-worktree overlap is an integration concern, while sequential dependencies or a shared design decision stay together. Ask before work beyond the approved scope unless explicit standing permission covers it.'
    : 'Sidequest has no usable project route here, so substantive work may stay inline. The first Board MCP call auto-registers this project; then use board_config to enable a category with an available executor before asking for board dispatch.';
  const inlineBoundary = dispatchAdmission === 'routed' ? '' : 'Specific one-file or one-prompt asks stay inline unless dependency or risk warrants dispatch; say why. Ask before work beyond the approved scope unless explicit standing permission covers it.';
  const fanoutGuidance = dispatchAdmission === 'routed' ? '' : 'For independent per-item work, shard implementation and read-only investigation tickets, then dispatch each wave concurrently; isolated-worktree overlap is an integration concern, while sequential dependencies or a shared design decision stay together.';
  const upstreamDefects = `If Sidequest itself misbehaves (a refusal contradicting observed state, a dead retrieval handle, a guard loop, a reproducible tool error), report it to the user with the reproducing evidence as an upstream defect; never encode a workaround into project rules, hooks, or memory, and mark any unavoidable stopgap temporary, naming the defect it awaits. ${upstreamDefectDestination()}`;
  const checkpoint = checkpointingGuidance(data);
  const recovery = 'Context is UTF-8 bounded. Omitted details name a typed board retrieval call.';
  const initialUserMessage = hasMidWaveBoard(data) ? '/sidequest:sidequest' : '';

  if (source === 'compact' || source === 'resume') {
    // SQ-197: a replacement compaction (PostCompact saw compact_summary === '') leaves prior
    // SessionStart re-grounding sitting verbatim in history. Emit a short note instead of
    // re-injecting the same block again; a normal summarized compaction keeps today's behaviour.
    // Peek only, never delete: codebase-mapper and live-rules read the same marker in parallel with
    // this hook (SQ-200).
    if (source === 'compact' && isReplacementCompaction(sessionId)) {
      emit(
        'sidequest: history retained across a replacement compaction; prior board/session context is already in the transcript.',
        restartNotice,
        initialUserMessage,
      );
      return;
    }
    emit(
      `=== sidequest (active — context restored) ===\n${recovery}\nROLE: ORCHESTRATOR. ${checkpoint}${checkpoint ? ' ' : ''}${boardAuthorization} ${watch} ${inlineBoundary} ${fanoutGuidance} ${upstreamDefects} Dispatch executors with the returned spawn unchanged. Ticket and dispatch before multi-file investigation. never TaskOutput. Reconnect Board MCP, re-dispatch, and spawn the exact returned executor before recovering lifecycle work. Use pulse/changes for liveness; a restored window replays background-task reminders that can name already-finished agents, so believe the board over them and do not investigate. Never TaskStop an executor: a finished one has already stopped, and its dispatch name is a SendMessage address, not a TaskStop task id. Keep live claims, retained continuations, and integration candidates steerable. If a board path refuses verified work, deliver it yourself through groomClose with deliveryCommit and record the refusal evidence. Board MCP is the lifecycle authority; no Sidequest CLI or raw Agent fallback.`,
      restartNotice,
      initialUserMessage,
    );
    return;
  }

  emit(
    `=== sidequest (active) ===\n${recovery}\nROLE: ORCHESTRATOR. ${checkpoint}${checkpoint ? ' ' : ''}${boardAuthorization} ${watch} ${inlineBoundary} ${fanoutGuidance} ${upstreamDefects} Substantive multi-file changes and investigations need tickets, then dispatch and the returned executor. Operational requests can run inline. Use board MCP tools first. Tiny lookups use Read, Glob, Grep, or WebFetch. Do not use TaskOutput. One diagnose-first retry; two failures need evidence and user escalation. Never TaskStop an executor: a finished one has already stopped, and its dispatch name is a SendMessage address, not a TaskStop task id. Keep live claims, retained continuations, and integration candidates steerable. When a board path refuses verified work, deliver it yourself through groomClose with deliveryCommit and record the refusal evidence. Workers own claimed work and report conflicts, verification, and cleanup.`,
    restartNotice,
    initialUserMessage,
  );
}

main().catch((error: unknown) => {
  console.error(`sidequest: session-start failed: ${error instanceof Error ? error.message : String(error)}`);
});
