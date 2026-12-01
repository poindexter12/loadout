#!/usr/bin/env node
import { failClosedOnBoardBusy, refuseWhenBoardBusy } from './shared/sqlite-budget.js';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readStdin, stringField, isRecord } from './shared/input.js';
import { writeDeny } from './shared/output.js';
import { runtimeModule } from './shared/paths.js';
import {
  bindObservedRuntimeIdentityOnce,
  cachedBaselineAncestry,
  canonicalPath,
  enclosingCheckout,
  executorAgent,
  hookSessionId,
  identityDiagnosis,
  isolationExpectation,
  observedGitFacts,
  unboundClaim,
  type CheckoutLocation,
  type IdentityDiagnosis,
  type IsolationExpectation,
  type ObservedGitFacts,
} from './shared/runtime-identity.js';

// An isolation guard: refuse under board lock contention rather than allow a write unchecked (SQ-133).
failClosedOnBoardBusy();

const leaseKernel = require(runtimeModule('kernel/worktree')) as {
  createWorktreeLease: (facts: unknown) => unknown;
  worktreeWriteDecision: (lease: unknown, target: string) => { allowed: boolean; reason: string };
  externalWorktreeWriteDecision: (facts: unknown, target: string) => { allowed: boolean; reason: string };
};

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function targetPath(input: Record<string, unknown>): string {
  const toolInput = input.tool_input;
  if (!isRecord(toolInput)) return '';
  const value = toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path;
  const target = value == null ? '' : String(value);
  return target && path.isAbsolute(target) ? path.resolve(target) : '';
}

function samePath(a: string, b: string): boolean {
  const normalize = (value: string) => {
    const resolved = canonicalPath(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}

function registeredProjectCheckout(root: string): boolean {
  try {
    const store = require(runtimeModule('store')) as {
      findProject: (project: string) => { ok?: boolean };
    };
    return Boolean(store.findProject(root)?.ok);
  } catch (error) {
    refuseWhenBoardBusy(error);
    return false;
  }
}

function observedWorktreeLease(found: IsolationExpectation | null, worktree: string, agentId: string, sessionId: string) {
  const git = (args: string[]) => execFileSync('git', args, {
    cwd: worktree,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  const gitPath = (value: string) => path.isAbsolute(value) ? value : path.resolve(worktree, value);
  // SQ-303: these three facts are files in git's own layout, so read them rather than spawning three
  // `git rev-parse` processes on every executor write. The spawns stay as the fallback for a layout the
  // reader will not guess at, including an unborn HEAD, where the throw below is the refusal.
  let observed: ObservedGitFacts | null = observedGitFacts(worktree);
  if (!observed) {
    observed = {
      gitDirectory: gitPath(git(['rev-parse', '--git-dir'])),
      commonGitDirectory: gitPath(git(['rev-parse', '--git-common-dir'])),
      revision: git(['rev-parse', '--verify', 'HEAD^{commit}']),
    };
  }
  // `merge-base --is-ancestor` reports its answer as an exit code, so the false case arrives as a throw
  // and has to be told apart from a probe that could not run at all. Anything other than a clean exit 1
  // stays 'unknown', which keeps refusing rather than guessing the worktree is on the right history.
  const baselineAncestry = (baseline: string | null): 'ancestor' | 'unrelated' | 'unknown' => {
    if (!baseline) return 'unknown';
    return cachedBaselineAncestry(sessionId, baseline, observed!.revision, () => {
      try {
        git(['merge-base', '--is-ancestor', baseline, 'HEAD']);
        return 'ancestor';
      } catch (error) {
        return (error as { status?: number }).status === 1 ? 'unrelated' : 'unknown';
      }
    });
  };
  const repository = found?.projectPath || worktree;
  return leaseKernel.createWorktreeLease({
    repository,
    gitDirectory: observed.gitDirectory,
    commonGitDirectory: observed.commonGitDirectory,
    dispatchRef: found?.ref || null,
    dispatchBaseline: found?.dispatchBaseline || null,
    sanctionedRevisions: found?.sanctionedRevisions || [],
    baselineAncestry: baselineAncestry(found?.dispatchBaseline || null),
    claimHeld: Boolean(found?.claimHeld),
    observedRevision: observed.revision,
    observedWorktree: worktree,
    boundRevision: found?.expectedRevision || null,
    boundWorktree: found?.sharedTree ? found.projectPath : found?.expectedWorktree || null,
    boundGitDirectory: found?.sharedTree ? null : found?.expectedGitDirectory || null,
    boundCommonGitDirectory: found?.sharedTree ? null : found?.expectedCommonGitDirectory || null,
    boundCheckoutInstance: found?.sharedTree ? null : found?.expectedCheckoutInstance || null,
    identity: found?.identityBound ? { status: 'bound', agentId } : { status: 'unknown' },
    phase: found?.terminal ? 'terminal' : found?.phase || 'created',
    locked: false,
    liveness: found?.terminal
      ? { status: 'terminal', evidence: 'the dispatch is terminal' }
      : found ? { status: 'live', evidence: `dispatch ${found.ref} is active` } : { status: 'unknown', evidence: 'no dispatch matched this agent' },
    provisioning: 'host',
  });
}

function expectedWorktree(found: IsolationExpectation): string {
  if (found.sharedTree && found.projectPath) return found.projectPath;
  return found.expectedWorktree || '(immutable worktree binding unavailable)';
}

function boundedText(value: string, limit: number): string {
  if (Buffer.byteLength(value, 'utf8') <= limit) return value;
  const suffix = '…';
  let result = '';
  let bytes = Buffer.byteLength(suffix, 'utf8');
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > limit) break;
    result += character;
    bytes += characterBytes;
  }
  return `${result}${suffix}`;
}

// A refusal stays short by capping each fact, but the cap has to leave the line that EXPLAINS the refusal
// intact: the lease decision is a full sentence naming the cause, and truncating it once cut the sentence
// saying scope was not the problem, which is the sentence an executor most needs (SQ-2182). Keying the cap
// on the label beats keying it on the recovery prose, which silently changed limits when wording changed.
const REFUSAL_FACT_LIMITS: Record<string, number> = { 'writing to': 60, 'lease decision': 240 };
const DEFAULT_REFUSAL_FACT_LIMIT = 140;

function boundedRefusal(summary: string, facts: Array<[string, string]>, recovery: string): string {
  const factLines = facts.map(([label, value]) => `  ${label}: ${boundedText(value, REFUSAL_FACT_LIMITS[label] ?? DEFAULT_REFUSAL_FACT_LIMIT)}`);
  return [
    `sidequest: refusing this write. ${boundedText(summary, 180)}`,
    ...factLines,
    `Recovery: ${recovery}`,
  ].join('\n');
}

// The refusal has to be usable by an agent that believes it is isolated: name
// the ticket, the tree it was promised, the tree it is actually writing to, and
// the one move that saves the work. Losing the worktree is a platform failure,
// not executor misbehaviour, so the message must not read like an accusation.
function refusal(found: IsolationExpectation, target: string, repoRoot: string, cwd: string): string {
  const expected = expectedWorktree(found);
  const sharedCheckout = `${repoRoot}${cwd && !samePath(cwd, repoRoot) ? ` (cwd ${cwd})` : ''}`;
  return boundedRefusal(
    `${found.ref} was dispatched with worktree isolation, but this write lands in the SHARED checkout.`,
    [['expected worktree', expected], ['writing to', target], ['shared checkout', sharedCheckout]],
    `This is a harness worktree-loss failure, not executor behavior. Stop writing, tell the orchestrator "${found.ref} lost its worktree, re-dispatch it", and leave the shared tree untouched. Report any staged work.`,
  );
}

function terminalRefusal(found: IsolationExpectation, target: string): string {
  // A submitted ticket stays doing with its candidate parked, so "terminal board state" is false and
  // "Redispatch the ticket" is impossible until integrate, rework, or abandon. Name the route that works
  // (SQ-463).
  if (found.terminalOutcome === 'submitted') {
    const owner = found.submissionOwner || '<candidate-owner>';
    return boundedRefusal(
      `${found.ref}: this executor's attempt ended when it submitted; the candidate is pending integration and the write lease ended with the claim.`,
      [['writing to', target]],
      `Do not work around this, resume this executor, or re-arm any Monitor. Stop owned background tasks and end this executor. If the candidate needs repair before integration, the orchestrator runs rework(by:"${owner}") and dispatches a fresh repair executor; a review-bound candidate follows the review's oracle and repair flow instead.`,
    );
  }
  return boundedRefusal(
    `${found.ref} already reached a terminal board state, so this executor has no legal write target.`,
    [['writing to', target]],
    'Do not work around this or re-arm any Monitor. Stop owned background tasks and end this executor. Redispatch the ticket if more work is needed.',
  );
}

// Which checkout the write landed in changes what went wrong. In the shared tree it means an executor
// writing somewhere it was never sent. Inside a linked worktree it means the board cannot resolve a run
// that IS where it belongs, and calling that a shared-checkout write pointed every reader at the wrong
// fault while the real one, an unresolvable dispatch identity, went unnamed (SQ-2189).
function unknownRefusal(target: string, repo: CheckoutLocation, diagnosis: IdentityDiagnosis | null, unboundRef: string | null = null): string {
  // Terse on purpose: the fact lines are byte-capped, and a prose version of these five counts is long
  // enough that the last and most diagnostic of them gets truncated away.
  const matches = diagnosis
    ? `live ${diagnosis.live}, session ${diagnosis.session}, session+executor ${diagnosis.sessionExecutor}, agent id ${diagnosis.agent}, worktree ${diagnosis.worktree}`
    : '(unavailable)';
  const unboundSummary = unboundRef
    ? `this executor's claim on ${unboundRef} is not bound to an agent id.`
    : repo.linked
      ? 'This executor is in an isolated worktree the board cannot match to any dispatch record, so it holds no write authority here.'
      : 'This executor has no active dispatch record for a shared-checkout write.';
  const recovery = unboundRef
    ? 'Claim through the Sidequest MCP hook so it can attach this runtime agent id. Redispatch alone does not bind this claim; stop and report this refusal.'
    : 'Do not work around this. If this is the same live claim after an API resume, call mcp__plugin_sidequest_board__dispatch({ ref: "<ref>", recoveryEvidence: "<observed refusal>", claimHolder: "<your by>", worktree: "<linked checkout>" }) before writing. It verifies the stored executor, re-mints the token, and re-binds this worktree without releasing. Otherwise stop owned background tasks, report these dispatch-record counts, and redispatch before making more changes.';
  return boundedRefusal(
    unboundSummary,
    [['writing to', target], [repo.linked ? 'isolated worktree' : 'shared checkout', repo.root], ['dispatch records', matches]],
    recovery,
  );
}

function projectRefusal(found: IsolationExpectation, target: string): string {
  return boundedRefusal(
    `${found.ref} belongs to a different project than this target.`,
    [['writing to', target]],
    'Do not work around this. End the executor and redispatch the ticket for the correct project.',
  );
}

function leaseRefusal(found: IsolationExpectation | null, target: string, reason: string): string {
  return boundedRefusal(
    `${found?.ref || 'This executor'} has no write lease for the observed worktree.`,
    [['writing to', target], ['lease decision', reason]],
    'Do not work around this. Stop writing and ask the orchestrator to redispatch the ticket.',
  );
}

function linkedWorktreeLeaseRefusal(found: IsolationExpectation, target: string, actualRoot: string, reason: string): string {
  const expected = found.expectedWorktree || '(unavailable)';
  // The whole refusal shares one hook byte budget, and a worktree path is the longest thing in it. When the
  // executor IS in its assigned tree the two paths are identical, so printing both spent ~130 bytes saying
  // nothing and pushed the lease decision, the only line naming the cause, past the budget (SQ-2182).
  const worktreeFacts: Array<[string, string]> = found.expectedWorktree && samePath(expected, actualRoot)
    ? [['worktree', actualRoot]]
    : [['expected worktree', expected], ['actual worktree', actualRoot]];
  return boundedRefusal(
    `${found.ref} has no write lease for this linked worktree.`,
    [...worktreeFacts, ['writing to', target], ['lease decision', reason]],
    'Use the worktree assigned to this executor. If it no longer exists, stop and ask the orchestrator to redispatch the ticket.',
  );
}

// SQ-258: a checkout whose common Git directory is not the dispatch repository's belongs to another
// repository entirely. No repository-relative lease can ever cover it; only an orchestrator grant can.
function foreignRepositoryCheckout(found: IsolationExpectation, checkoutRoot: string): string | null {
  if (!found.projectPath) return null;
  const facts = observedGitFacts(checkoutRoot);
  if (!facts) return null;
  return samePath(facts.commonGitDirectory, path.join(found.projectPath, '.git')) ? null : facts.commonGitDirectory;
}

function externalWorktreeWriteAllowed(found: IsolationExpectation, checkoutRoot: string, target: string): boolean {
  if (!found.externalWorktrees?.length) return false;
  // Fail closed: without the checkout's own Git facts the guard cannot prove the target is not another
  // checkout of the dispatch repository, which no grant may reopen.
  const commonGitDirectory = foreignRepositoryCheckout(found, checkoutRoot);
  if (!commonGitDirectory) return false;
  return leaseKernel.externalWorktreeWriteDecision({
    roots: found.externalWorktrees,
    repository: found.projectPath,
    targetCommonGitDirectory: commonGitDirectory,
    claimHeld: Boolean(found.claimHeld),
    identityBound: Boolean(found.identityBound),
    terminal: Boolean(found.terminal),
  }, target).allowed;
}

function foreignWorktreeRefusal(found: IsolationExpectation, target: string, actualRoot: string, reason: string): string {
  return boundedRefusal(
    `${found.ref} has no write lease for this linked worktree of another repository.`,
    [['foreign worktree', actualRoot], ['writing to', target], ['lease decision', reason]],
    `If the user approved this checkout, ask the orchestrator to grant its root: update({ ref: "${found.ref}", externalWorktrees: ["<root>"] }). Do not copy files in through Bash.`,
  );
}

function main(): void {
  const input = readStdin();
  if (!input || !WRITE_TOOLS.has(stringField(input, 'tool_name'))) return;
  const agentId = stringField(input, 'agent_id', 'agentId');
  const executor = stringField(input, 'agent_type', 'agentType', 'subagent_type');
  if (!agentId || !executorAgent(executor)) return;

  const target = targetPath(input);
  if (!target) return;
  const repo = enclosingCheckout(path.dirname(canonicalPath(target)));
  if (!repo) return;
  const sessionId = hookSessionId(input);
  let found = isolationExpectation(input, agentId, executor, true, repo.root);
  // SQ-303: binding is once-per-agent work. Re-offering the same checkout every write re-ran a board write
  // transaction on the Edit path, and a second full board read behind it, for an answer that cannot change.
  if (!found?.terminal && !found?.identityBound && (repo.linked || (!found && registeredProjectCheckout(repo.root)))
    && bindObservedRuntimeIdentityOnce(input, agentId, executor, repo.root)) {
    found = isolationExpectation(input, agentId, executor, true, repo.root);
  }
  if (found?.terminal) {
    writeDeny('PreToolUse', terminalRefusal(found, target));
    return;
  }
  if (!found) {
    try {
      const decision = leaseKernel.worktreeWriteDecision(observedWorktreeLease(null, repo.root, agentId, sessionId), target);
      if (!decision.allowed) {
        const diagnosis = identityDiagnosis(input, agentId, executor, repo.root);
        const unbound = unboundClaim(input, executor, repo.root);
        writeDeny('PreToolUse', unknownRefusal(target, repo, diagnosis, unbound?.ref || null));
      }
    } catch (_) {
      const diagnosis = identityDiagnosis(input, agentId, executor, repo.root);
      const unbound = unboundClaim(input, executor, repo.root);
      writeDeny('PreToolUse', unknownRefusal(target, repo, diagnosis, unbound?.ref || null));
    }
    return;
  }
  try {
    if (externalWorktreeWriteAllowed(found, repo.root, target)) return;
  } catch (_) {
    // An unreadable grant never admits a write; the ordinary lease below decides.
  }
  try {
    const decision = leaseKernel.worktreeWriteDecision(observedWorktreeLease(found, repo.root, agentId, sessionId), target);
    if (!decision.allowed) {
      const message = foreignRepositoryCheckout(found, repo.root)
        ? foreignWorktreeRefusal(found, target, repo.root, decision.reason)
        : !found.sharedTree && repo.linked
        ? linkedWorktreeLeaseRefusal(found, target, repo.root, decision.reason)
        : !found.sharedTree
          ? refusal(found, target, repo.root, stringField(input, 'cwd'))
          : leaseRefusal(found, target, decision.reason);
      writeDeny('PreToolUse', message);
    }
  } catch (_) {
    writeDeny('PreToolUse', leaseRefusal(found, target, 'the observed Git facts could not hydrate a lease.'));
  }
}

try {
  main();
} catch (error) {
  refuseWhenBoardBusy(error);
  process.exit(0);
}
