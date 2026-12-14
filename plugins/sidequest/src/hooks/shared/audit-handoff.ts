import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSidequestHome } from '../../lib/claude-home.js';
import { stringField, type HookInput } from './input.js';
import { pluginRoot } from './paths.js';

const DEFAULT_AUDIT_DEADLINE_MS = 2500;
export const AUDIT_DEFERRAL_NOTICE = 'sidequest: audit report exceeded its SessionStart budget and is still running in the background.';
export const AUDIT_FAILED_NOTICE = 'sidequest: audit report could not run; run `sidequest audit` for detail.';

type AuditHandoffReport = Readonly<{ summary?: string }>;

export function auditDeadlineMs(): number {
  const raw = Number(process.env.SIDEQUEST_AUDIT_DEADLINE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_AUDIT_DEADLINE_MS;
}

function stateDirectory(): string {
  const home = resolveSidequestHome();
  return path.join(home, 'audit-reports');
}

export function auditReportFile(cwd: string): string {
  const key = crypto.createHash('sha1').update(path.resolve(cwd || '.')).digest('hex').slice(0, 16);
  return path.join(stateDirectory(), `${key}.json`);
}

export function writeAuditHandoffReport(cwd: string, report: AuditHandoffReport): void {
  try {
    fs.mkdirSync(stateDirectory(), { recursive: true });
    fs.writeFileSync(auditReportFile(cwd), JSON.stringify({ summary: String(report.summary || ''), finishedAt: new Date().toISOString() }));
  } catch (_) {
    // Audit is advisory and must never fail SessionStart.
  }
}

// SQ-485: a resumed or compacted session used to spawn a fresh audit child (which spawned two gateway probes of
// its own) even when the last start's report was a minute old. The report now stays on disk with a surfacedAt
// stamp instead of being deleted when read, so its age can gate the next spawn.
export const AUDIT_REPORT_FRESH_MS = 10 * 60 * 1000;

type StoredAuditReport = Readonly<{ summary: string; finishedAt: string; surfacedAt: string }>;

function readAuditHandoffReport(cwd: string): StoredAuditReport | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(auditReportFile(cwd), 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      summary: String(parsed.summary || ''),
      finishedAt: typeof parsed.finishedAt === 'string' ? parsed.finishedAt : '',
      surfacedAt: typeof parsed.surfacedAt === 'string' ? parsed.surfacedAt : '',
    };
  } catch (_) {
    return null;
  }
}

function markSurfaced(cwd: string, report: StoredAuditReport): void {
  if (report.surfacedAt) return;
  try {
    fs.writeFileSync(auditReportFile(cwd), JSON.stringify({ ...report, surfacedAt: new Date().toISOString() }));
  } catch (_) {
    // Advisory: an unmarked report is surfaced once more, which is what the old delete-on-read did on failure.
  }
}

/** A report this young is still the answer: a resume or compaction surfaces it instead of starting another audit. */
export function auditReportFresh(report: { finishedAt?: string } | null, now = Date.now()): boolean {
  const finished = report && report.finishedAt ? Date.parse(report.finishedAt) : NaN;
  return Number.isFinite(finished) && now - finished >= 0 && now - finished <= AUDIT_REPORT_FRESH_MS;
}

// Surfaces a report once: the summary of an audit that finished after its start stopped waiting rides into the next
// start, and is not repeated after that.
function drainAuditHandoffReport(cwd: string): string | null {
  const report = readAuditHandoffReport(cwd);
  if (!report || report.surfacedAt) return null;
  markSurfaced(cwd, report);
  return report.summary;
}

function auditCwd(data: HookInput): string {
  return stringField(data, 'cwd', 'project_dir', 'projectDir') || process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

/** Runs report-only audit in a detached child so SessionStart never waits unbounded. */
export async function runAuditHandoff(data: HookInput): Promise<string[]> {
  const cwd = auditCwd(data);
  const source = stringField(data, 'source');
  if (source === 'resume' || source === 'compact') {
    const stored = readAuditHandoffReport(cwd);
    if (stored && auditReportFresh(stored)) {
      markSurfaced(cwd, stored);
      return stored.summary ? [stored.summary] : [];
    }
  }
  const carried = drainAuditHandoffReport(cwd);
  const notices = carried ? [carried] : [];
  let child;
  try {
    child = spawn(process.execPath, [
      path.join(pluginRoot(), 'hooks', 'audit-report.js'),
      '--cwd', cwd,
    ], { detached: true, stdio: 'ignore', windowsHide: true });
  } catch (_) {
    return [...notices, AUDIT_FAILED_NOTICE];
  }

  const budget = auditDeadlineMs();
  const outcome = await new Promise<'exited' | 'deferred' | 'failed'>((resolve) => {
    if (budget === 0) return resolve('deferred');
    const timer = setTimeout(() => resolve('deferred'), budget);
    child.once('exit', () => { clearTimeout(timer); resolve('exited'); });
    child.once('error', () => { clearTimeout(timer); resolve('failed'); });
  });
  if (outcome === 'failed') return [...notices, AUDIT_FAILED_NOTICE];
  if (outcome === 'deferred') {
    child.unref();
    return [...notices, `${AUDIT_DEFERRAL_NOTICE} Progress at the ${budget}ms budget; the detached report will be surfaced on the next session start.`];
  }
  const summary = drainAuditHandoffReport(cwd);
  return summary ? [...notices, summary] : notices;
}
