import test from 'node:test';
import assert from 'node:assert/strict';

const { deliveryCommit, findLandedFixes, releasedIn } = require('../lib/audit/local');
const { auditReport } = require('../lib/audit/report');

function log(records: Array<{ sha: string; date: string; subject: string; body?: string }>) {
  return records.map((record) => `${record.sha}\x1f${record.date}\x1f${record.subject}\x1f${record.body || ''}\x1e`).join('');
}

function localGit(options: { log?: string; fragments?: string; changelog?: string; tags?: string; ancestors?: Record<string, string | null> } = {}) {
  const calls: string[][] = [];
  const git = (args: string[]) => {
    calls.push(args);
    if (args.join(' ') === 'rev-parse --verify origin/main') return 'main-sha';
    if (args.join(' ') === 'rev-parse --verify main') return 'main-sha';
    if (args[0] === 'log') return options.log ?? '';
    if (args[0] === 'ls-tree') return options.fragments ?? '';
    if (args[0] === 'show') return options.changelog ?? '';
    if (args.join(' ') === 'tag --contains abc1234 --list v* --sort=creatordate') return options.tags ?? '';
    if (args[0] === 'merge-base') return options.ancestors?.[args[args.length - 1] || ''] ?? null;
    throw new Error(`unexpected git command: ${args.join(' ')}`);
  };
  return { git, calls };
}

function activeTicket(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tk_7',
    ref: 'SQ-7',
    status: 'todo',
    createdAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

test('findLandedFixes accepts subject-tagged releases and fixes with delivery evidence', () => {
  const { git, calls } = localGit({
    log: log([
      { sha: '75', date: '2026-01-03T00:00:00.000Z', subject: 'release v4.0.0 (SQ-75)', body: '' },
      { sha: '156', date: '2026-01-04T00:00:00.000Z', subject: 'fix(sidequest): tighten audit evidence (SQ-156)', body: '' },
    ]),
    fragments: '.release/unreleased/SQ-156.md\n',
    changelog: '# Changelog\n\n## v4.0.0 (2026-01-05)\n\n- Release (SQ-75)\n',
  });

  assert.deepEqual(findLandedFixes([
    activeTicket({ id: 'tk_75', ref: 'SQ-75' }),
    activeTicket({ id: 'tk_156', ref: 'SQ-156' }),
  ], git), [
    {
      ticketId: 'tk_75',
      ref: 'SQ-75',
      status: 'todo',
      commits: [{ sha: '75', subject: 'release v4.0.0 (SQ-75)', date: '2026-01-03T00:00:00.000Z' }],
      fragment: false,
      changelogVersion: 'v4.0.0',
    },
    {
      ticketId: 'tk_156',
      ref: 'SQ-156',
      status: 'todo',
      commits: [{ sha: '156', subject: 'fix(sidequest): tighten audit evidence (SQ-156)', date: '2026-01-04T00:00:00.000Z' }],
      fragment: true,
      changelogVersion: null,
    },
  ]);
  assert.equal(calls.filter((args) => args[0] === 'log').length, 1);
});

test('findLandedFixes rejects body-only and unrelated delivery references', () => {
  const { git } = localGit({
    log: log([
      { sha: '128', date: '2026-01-03T00:00:00.000Z', subject: 'fix(sidequest): capture verification budget', body: '(SQ-45, SQ-128) could never pass the submit gate.' },
      { sha: '81', date: '2026-01-04T00:00:00.000Z', subject: 'fix(sidequest): repair SQ-162', body: "SQ-81's shell stood in the canonical path." },
      { sha: '121', date: '2026-01-05T00:00:00.000Z', subject: 'chore(upstream): record UP-004 (SQ-121)', body: 'ledger note, not a fix' },
    ]),
  });

  assert.deepEqual(findLandedFixes([
    activeTicket({ id: 'tk_128', ref: 'SQ-128' }),
    activeTicket({ id: 'tk_81', ref: 'SQ-81' }),
    activeTicket({ id: 'tk_121', ref: 'SQ-121' }),
  ], git), []);
});

test('findLandedFixes ignores a reused ref in a commit older than the ticket', () => {
  const { git } = localGit({
    log: log([{ sha: 'old', date: '2026-01-01T00:00:00.000Z', subject: 'fix SQ-7', body: '' }]),
  });

  assert.deepEqual(findLandedFixes([activeTicket()], git), []);
});

test('findLandedFixes skips archived tickets without reading git', () => {
  const { git, calls } = localGit();

  assert.deepEqual(findLandedFixes([activeTicket({ archived: true })], git), []);
  assert.deepEqual(calls, []);
});

test('findLandedFixes returns null when git evidence cannot be read', () => {
  assert.equal(findLandedFixes([activeTicket()], () => null), null);
});

test('releasedIn returns null for a done ticket whose delivery has no release tag', () => {
  const { git } = localGit({ tags: '' });
  const ticket = activeTicket({ status: 'done', submission: { integration: { deliveryCommit: 'abc1234' } } });

  assert.equal(releasedIn(ticket, git), null);
});

test('releasedIn returns the earliest containing tag with one bounded lookup', () => {
  const { git, calls } = localGit({ tags: 'v3.2.0\nv3.3.0\n' });
  const ticket = activeTicket({ status: 'done', completion: { delivery: { commit: 'abc1234' } } });

  assert.deepEqual(releasedIn(ticket, git), { version: '3.2.0', tag: 'v3.2.0' });
  assert.deepEqual(calls.filter((args) => args[0] === 'tag'), [['tag', '--contains', 'abc1234', '--list', 'v*', '--sort=creatordate']]);
  assert.equal(calls.some((args) => args[0] === 'merge-base'), false);
});

test('releasedIn explains a done ticket without a recoverable delivery commit', () => {
  const { git, calls } = localGit();
  const submittedOnly = activeTicket({ status: 'done', submission: { commit: 'abc1234', commits: ['abc1234'] } });

  assert.deepEqual(releasedIn(submittedOnly, git), {
    version: null,
    tag: null,
    reason: 'delivery_commit_unavailable',
  });
  assert.deepEqual(calls, []);
});

test('releasedIn returns null rather than throwing when tag lookup fails', () => {
  const ticket = activeTicket({ status: 'done', submission: { integration: { deliveryCommit: 'abc1234' } } });

  assert.deepEqual(releasedIn(ticket, () => null), {
    version: null,
    tag: null,
    reason: 'git_evidence_unavailable',
  });
});

// SQ-526: a local-mode integration (the SQ-281 shape) recorded its landing only
// as integration.resultingHead / pinnedCommit under a successful outcome.
function localModeSubmission(integration: Record<string, unknown>) {
  return {
    commit: 'pin0001',
    commits: ['pin0001'],
    integratedAt: '2026-10-13T00:30:17.843Z',
    integration: { mode: 'merge', targetBranch: 'main', outcome: 'verified', ...integration },
  };
}

test('releasedIn reports the release of a local-mode integration recorded only as resultingHead', () => {
  const { git, calls } = localGit({ tags: 'v4.29.0\nv4.30.0\n' });
  const ticket = activeTicket({ status: 'done', submission: localModeSubmission({ resultingHead: 'abc1234' }) });

  assert.equal(deliveryCommit(ticket), 'abc1234');
  assert.deepEqual(releasedIn(ticket, git), { version: '4.29.0', tag: 'v4.29.0' });
  assert.deepEqual(calls.filter((args) => args[0] === 'tag'), [['tag', '--contains', 'abc1234', '--list', 'v*', '--sort=creatordate']]);
});

test('deliveryCommit prefers resultingHead, then pinnedCommit, for a delivered integration', () => {
  assert.equal(deliveryCommit({ submission: localModeSubmission({ pinnedCommit: 'pin0001', resultingHead: 'head001' }) }), 'head001');
  assert.equal(deliveryCommit({ submission: localModeSubmission({ pinnedCommit: 'pin0002' }) }), 'pin0002');
  assert.equal(deliveryCommit({ submission: localModeSubmission({ outcome: 'delivered', resultingHead: 'head002' }) }), 'head002');
  assert.equal(
    deliveryCommit({ submission: localModeSubmission({ deliveryCommit: 'dlv0001', resultingHead: 'head003' }) }),
    'dlv0001',
    'a recorded deliveryCommit still wins over the local-mode fallback',
  );
});

test('deliveryCommit falls back to the last submitted commit of an integrated submission', () => {
  const submission = { commit: 'c2', commits: ['c1', 'c2'], integratedAt: '2026-10-13T00:30:17.843Z' };
  assert.equal(deliveryCommit({ submission }), 'c2');
});

test('deliveryCommit returns null for a submission that was never integrated', () => {
  assert.equal(deliveryCommit({ submission: { commit: 'c1', commits: ['c1'] } }), null);
  for (const outcome of ['failed', 'abandoned', 'superseded', 'pending', 'awaiting-merge']) {
    const submission = { commit: 'c1', commits: ['c1'], integratedAt: '2026-10-13T00:30:17.843Z', integration: { outcome, pinnedCommit: 'c1', resultingHead: 'h1' } };
    assert.equal(deliveryCommit({ submission }), null, `outcome ${outcome} is not a delivery`);
  }
});

test('releasedIn says a read-only or submission-less done ticket made no repository change', () => {
  const { git, calls } = localGit();
  const noChange = { version: null, tag: null, reason: 'no_repository_change' };

  assert.deepEqual(releasedIn(activeTicket({ status: 'done', dispatch: { readonly: true } }), git), noChange);
  assert.deepEqual(releasedIn(activeTicket({ status: 'done', readonlyOverride: true }), git), noChange);
  assert.deepEqual(releasedIn(activeTicket({ status: 'done' }), git), noChange);
  assert.deepEqual(calls, []);
});

test('audit warns in plain words that a no-change ticket leaves its linked issue open', () => {
  const { git } = localGit();
  const spike = activeTicket({ id: 'tk_204', ref: 'SQ-204', status: 'done', dispatch: { readonly: true } });
  const links = [{ ticketId: 'tk_204', ref: 'SQ-204', provider: 'github', repo: 'owner/repo', number: 21 }];
  const gh = (_program: string, args: string[]) => {
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify([{ number: 21, state: 'OPEN', labels: [], title: 'spike' }]);
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };

  const report = auditReport({ tickets: [spike], links, git, gh, repo: 'owner/repo' });

  assert.ok(
    report.warnings.includes('SQ-204: made no repository change, so no release closes its linked issue; close #21 by hand if the work is finished.'),
    report.warnings.join('\n'),
  );
  assert.equal(report.warnings.some((warning: string) => /cannot be determined/.test(warning)), false);
});

// SQ-527: the operator closes a no-change ticket's issue by hand, as the SQ-526
// warning says. The audit (and cut.mjs's `audit --apply` after a push) must not
// then propose reopening it.
function spikeAudit(issueState: 'OPEN' | 'CLOSED', apply = false) {
  const { git } = localGit();
  const spike = activeTicket({ id: 'tk_204', ref: 'SQ-204', status: 'done', dispatch: { readonly: true } });
  const links = [{ ticketId: 'tk_204', ref: 'SQ-204', provider: 'github', repo: 'owner/repo', number: 21 }];
  const ghCalls: string[] = [];
  const gh = (_program: string, args: string[]) => {
    ghCalls.push(args.join(' '));
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify([{ number: 21, state: issueState, labels: [], title: 'spike' }]);
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { report: auditReport({ tickets: [spike], links, git, gh, repo: 'owner/repo' }, apply), ghCalls };
}

test('a done no-change ticket whose linked issue was closed by hand gets no drift proposal (no reopen)', () => {
  const { report } = spikeAudit('CLOSED');
  assert.deepEqual(report.linkedDrift, [], JSON.stringify(report.linkedDrift));

  const applied = spikeAudit('CLOSED', true);
  assert.deepEqual(applied.report.applied, []);
  assert.equal(applied.ghCalls.some((call) => /^issue (reopen|close|edit|comment)/.test(call)), false, applied.ghCalls.join('\n'));
});

test('a done no-change ticket whose linked issue is still open gets only the hand-close warning, never an auto-close', () => {
  const { report } = spikeAudit('OPEN');
  assert.deepEqual(report.linkedDrift, [], JSON.stringify(report.linkedDrift));
  assert.ok(report.warnings.includes('SQ-204: made no repository change, so no release closes its linked issue; close #21 by hand if the work is finished.'));

  const applied = spikeAudit('OPEN', true);
  assert.deepEqual(applied.report.applied, []);
  assert.equal(applied.ghCalls.some((call) => /^issue (reopen|close|edit|comment)/.test(call)), false, applied.ghCalls.join('\n'));
});

test('a delivered but unreleased done ticket still proposes reopening its closed linked issue', () => {
  const { git } = localGit({ tags: '' });
  const delivered = activeTicket({ id: 'tk_300', ref: 'SQ-300', status: 'done', submission: localModeSubmission({ resultingHead: 'abc1234' }) });
  const links = [{ ticketId: 'tk_300', ref: 'SQ-300', provider: 'github', repo: 'owner/repo', number: 30 }];
  const gh = (_program: string, args: string[]) => {
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify([{ number: 30, state: 'CLOSED', labels: [], title: 'fix' }]);
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };

  const report = auditReport({ tickets: [delivered], links, git, gh, repo: 'owner/repo' });

  assert.equal(report.linkedDrift.length, 1);
  assert.deepEqual(report.linkedDrift[0].actions, [{ type: 'addLabel', label: 'status:in-testing' }, { type: 'reopen' }]);
});
