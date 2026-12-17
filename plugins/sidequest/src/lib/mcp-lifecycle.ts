'use strict';

const {
  path,
  fs,
  store,
  work,
  worktrees,
  agentsync,
  commitScope,
  publish,
  execNames,
  claimRefusalMessage,
  assertSidequestInstall,
  assertDispatchTransport,
  resolveProject,
  runtimeSessionId,
  sessionOf,
  requireDispatchSession,
  workflowRecipe,
  requireBy,
  requireKnownModelFilter,
  requireKnownModel,
  pathList,
  provenNoOpCloseout,
  PROJECT_PROP,
  FILES_PROP,
  LABELS_PROP,
  CONTRACT_PROP,
  MODEL_FILTER_PROP,
  TOOL_DESCRIPTION_OVERRIDES,
  conciseDescription,
  validateStoryId,
  compactSchema,
  closeDispatchExecutor,
  mutationAck,
  integrationBranchAck,
  outOfScopeComment,
  COMPACT_RESULT_MAX_BYTES,
  COMPACT_PULSE_BODY_MAX_CHARS,
  PAGED_FULL_DEFAULT_LIMIT,
  PAGE_LIMIT_MAX,
  boundedExcerpt,
  compactComment,
  categoryListEntry,
  pageArguments,
  pageRows,
  pagedPayload,
  compactPulse,
  requiredText,
  requiredFinalReport,
  boundedSubmissionText,
  preserveRejectedSubmission,
  requiredReleaseReason,
  worktreeRoot,
  verifyEmbedsWorktreeRoot,
  withoutCategories,
  CATEGORY_TAXONOMY_WARNING,
  state,
} = require('./mcp-shared');
const { sourceRevisionBaseline } = require('./source-revision-capability');
const backupRefs = require('./backup-refs');
const { prDeliveryGuidance } = require('./refusal-guidance');
const { waivedSubmissionCandidate, verifiedSubmissionCandidate } = require('./store/submissions.js');

// Backups under refs/sidequest-backup/<REF>/ exist only to protect live work,
// so every board closure prunes those of any done ticket (SQ-178). Board-wide,
// so a ticket closed through another path is cleaned up at the next closure.
function pruneDoneBackupRefs(slug: string, projectPath: string): { backupRefsPruned: string[] } | null {
  try {
    const result = backupRefs.pruneBackupRefs(projectPath, (ref: string) => store.getTicket(slug, ref)?.status === 'done');
    return result.pruned.length ? { backupRefsPruned: result.pruned } : null;
  } catch (_) {
    return null;
  }
}

type ToolContext = { progress?: (update: { phase?: string; message?: string; total?: number }) => void };
type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: any;
  handler: (args: any, context?: ToolContext) => any | Promise<any>;
};

type ShippedPlugin = {
  name: string;
  source: string;
};

const VERIFICATION_WAIVER_PROP = {
  description: 'Required with skipVerify. Names the human authority, reason, affected gate, and a bounded scope or future expiry. Runtime validation rejects incomplete, expired, or non-object values.',
  properties: {
    authority: { description: 'Human authority granting this one waiver.' },
    reason: { description: 'Why the required verification cannot run.' },
    affectedGate: { description: 'Exact verification gate being waived.' },
    scope: { description: 'Bounded files, artifact, or delivery scope covered by the waiver.' },
    expiresAt: { description: 'Future ISO timestamp after which the waiver is invalid.' },
  },
};

function compactIntegrationDelivery(integration: any) {
  const { verify: _verify, ...delivery } = integration;
  return delivery;
}

function waveAssemblyAck(slug: string, result: any) {
  const wave = result.wave;
  const gate = result.gate;
  const omittedPendingOverlaps = Array.isArray(result.omittedPendingOverlaps) ? result.omittedPendingOverlaps : [];
  const overlapMessage = omittedPendingOverlaps.length
    ? ` Submitted candidates outside this wave overlap its declared scope: ${omittedPendingOverlaps.map((overlap: any) => `${overlap.ref} (${overlap.surfaces.join(', ')})`).join('; ')}. Include every required participant in the comma-separated ref string before delivery.`
    : '';
  return Object.assign(mutationAck(slug, result), {
    action: result.ok ? 'wave_assembled' : 'wave_assembly_refused',
    ...(wave ? { wave } : {}),
    ...(wave?.id ? { waveId: wave.id } : {}),
    ...(Array.isArray(wave?.participants) ? { participantRefs: wave.participants } : {}),
    ...(gate ? { gate } : {}),
    ...(gate?.state ? { gateState: gate.state } : {}),
    ...(result.assembly ? { assembly: result.assembly } : {}),
    ...(result.invalidated ? { invalidated: result.invalidated } : {}),
    ...(result.conflicts ? { conflicts: result.conflicts } : {}),
    ...(Array.isArray(result.conflictedPaths) ? { conflictedPaths: result.conflictedPaths } : {}),
    ...(omittedPendingOverlaps.length ? { omittedPendingOverlaps } : {}),
    ...(result.ok ? {
      deliveryRequired: true,
      message: `Wave ${wave.id} assembled with gate ${gate?.state || 'assembled'}. Call integrate again without wave to deliver it.${overlapMessage}`,
    } : {}),
  });
}

function deliveredAck(slug: string, result: any, integration: any, changed: any = {}) {
  const delivery = compactIntegrationDelivery(integration);
  const commits = Array.isArray(delivery.pinnedCommits)
    ? delivery.pinnedCommits
    : delivery.pinnedCommit ? [delivery.pinnedCommit] : [];
  const merged = delivery.mode === 'pr' && delivery.pr?.mergeCommit ? delivery.pr : null;
  const message = merged
    ? `Delivered ${commits.join(', ') || 'the wave'} to ${delivery.targetBranch || 'the integration target'} through PR #${merged.number} (${merged.url}), merged as ${merged.mergeCommit}.`
    : commits.length
    ? `Delivered ${commits.join(', ')} to ${delivery.targetBranch || 'the integration target'}.`
    : delivery.sourceRevision
      ? `Delivered source revision ${delivery.sourceRevision.source}:${delivery.sourceRevision.value}.`
      : 'Delivered the submitted candidate.';
  return mutationAck(slug, result, {
    action: 'delivered',
    delivery,
    message,
    ...changed,
  });
}

async function cleanupDeliveredWorktree(slug: string, projectPath: string, ticket: any, claimWasLive: boolean = false): Promise<void> {
  pruneDoneBackupRefs(slug, projectPath);
  try {
    const dispatch = ticket?.dispatch;
    if (!dispatch?.worktree || dispatch.sharedTree !== false || dispatch.continuation || store.boardConfig(slug)?.worktreeIsolation === false) return;
    const tickets = store.worktreeGcTickets().map((candidate: any) => (
      candidate.ref === ticket.ref && claimWasLive ? { ...candidate, claimLive: true } : candidate
    ));
    await worktrees.sweep(projectPath, tickets, {
      execute: true,
      currentPath: store.nearestRepoRoot(process.cwd()),
      integrationTarget: store.integrationTarget(slug),
      ticketRef: ticket.ref,
    });
  } catch (_) {
    // Delivery has already been durably recorded. SessionStart remains the backstop.
  }
}

function objectProperties(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)) : {};
}

function marketplacePlugins(repoPath: string): ShippedPlugin[] {
  const manifestPath = path.join(repoPath, '.claude-plugin', 'marketplace.json');
  if (!fs.existsSync(manifestPath)) return [];
  const manifest = objectProperties(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
  const plugins = Array.isArray(manifest.plugins) ? manifest.plugins : [];
  return plugins.flatMap((entry) => {
    const plugin = objectProperties(entry);
    const name = typeof plugin.name === 'string' ? plugin.name.trim() : '';
    const source = typeof plugin.source === 'string' ? plugin.source.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') : '';
    return name && source && !source.startsWith('../') ? [{ name, source }] : [];
  });
}

function missingReleaseFragment(repoPath: string, ref: string, changedPaths: string[]) {
  return store.missingReleaseFragment(repoPath, ref, changedPaths);
}

function missingReleaseFragmentMessage(ref: string, fragmentPath: string, plugins: ShippedPlugin[]): string {
  return store.missingReleaseFragmentMessage(ref, fragmentPath, plugins);
}

function rejectedRelatedReleaseFragments(slug: string, ticket: any): string[] {
  const relatedRefs = Array.isArray(ticket.links)
    ? ticket.links.filter((link: any) => link?.type === 'related').map((link: any) => link.ref)
    : [];
  return relatedRefs.flatMap((relatedRef: unknown) => {
    const source = store.getTicket(slug, relatedRef);
    if (source?.submission?.review?.outcome !== 'rejected') return [];
    const fragment = commitScope.ticketReleaseFragment(source.ref);
    return fragment ? [fragment] : [];
  });
}

// Keeps the commit refusal honest about which of the three cases a foreign fragment is
// in: already implicitly deletable, deletable once a `related` link exists, or owned by
// a ticket whose candidate no review rejected (SQ-304).
function foreignReleaseFragmentRefusal(operation: string, slug: string, ticket: any, fragments: string[]): string {
  return commitScope.foreignReleaseFragmentRefusalMessage(
    operation,
    ticket.ref,
    fragments,
    commitScope.foreignReleaseFragmentDiagnosis(
      fragments,
      rejectedRelatedReleaseFragments(slug, ticket),
      (ref: string) => store.getTicket(slug, ref),
    ),
  );
}

function ticketCommitScope(slug: string, ticket: any): string[] {
  return [...new Set([
    ...commitScope.ticketCommitScope(store.executionScope(slug, ticket), ticket.files, ticket.ref),
    ...rejectedRelatedReleaseFragments(slug, ticket),
  ])];
}

function combinedRefusal(ticket: any, failures: Array<{ reason: string; message: string }>) {
  const primary = failures[0];
  if (!primary) throw new Error('combined refusal requires at least one failure');
  return {
    ok: false,
    ticket,
    reason: primary.reason,
    message: failures.map((failure) => failure.message).join('\n\n'),
    failures,
  };
}

/*
 * A delivery can hold its client for the sum of two pinned verify runs — the
 * candidate gate and the merged-tree gate — and before SQ-355 it emitted nothing
 * in between. The client read that silence as a dead call and reported `failed`
 * on an integrate that had already merged, which invites a second integrate and
 * a third concurrent suite. Naming the phase is the point: an orchestrator can
 * tell a live gate from a wedged one without reading the process table, and a
 * gate that never changes phase still goes quiet and still times out.
 */
function integrationPhaseReporter(context?: ToolContext) {
  const progress = context?.progress;
  if (typeof progress !== 'function') return undefined;
  return (event: { phase: string; state: string; command?: string | null; status?: string | null; durationMs?: number | null }) => {
    const phase = `${event.phase} gate`;
    const detail = event.state === 'finished'
      ? `${phase} finished: ${event.status || 'unknown'}${Number.isFinite(Number(event.durationMs)) ? ` after ${Math.round(Number(event.durationMs) / 1000)}s` : ''}`
      : `${phase} started${event.command ? `: ${event.command}` : ''}`;
    progress({ phase: `${event.phase}:${event.state}`, message: `integrate: ${detail}` });
  };
}

// deliveryChannel mode "pr": integrate opens a PR instead of moving local main,
// so the publish lock does not apply. An unreadable channel keeps the lock.
function prDeliveryMode(slug: string): boolean {
  try {
    return store.resolveDeliveryConfig(slug)?.mode === 'pr';
  } catch (_) {
    return false;
  }
}

const PR_DELIVERY_REFUSAL_KEYS = ['cause', 'pr', 'waveId', 'branch', 'conflictedPaths', 'failingChecks', 'mergeCommit'];

// PR-mode refusals keep their cause and PR identity; mutationAck drops them.
function prDeliveryRefusalFields(delivery: any) {
  const fields: any = {};
  for (const key of PR_DELIVERY_REFUSAL_KEYS) {
    if (delivery?.[key] !== undefined) fields[key] = delivery[key];
  }
  const guidance = prDeliveryGuidance(String(delivery?.reason || ''));
  if (guidance) fields.guidance = guidance;
  return fields;
}

function awaitingMergeAck(slug: string, delivery: any) {
  const tickets = Array.isArray(delivery.tickets) ? delivery.tickets : [];
  return mutationAck(slug, delivery, {
    action: 'awaiting_merge',
    state: delivery.state,
    pr: delivery.pr,
    waveId: delivery.waveId,
    participantRefs: delivery.participants,
    tickets: tickets.map((entry: any) => (entry ? { ref: entry.ref, status: entry.status } : null)),
    ...(delivery.existing ? { existing: true } : {}),
    ...(delivery.checks ? { checks: delivery.checks } : {}),
    message: delivery.message,
    guidance: prDeliveryGuidance(delivery.state),
  });
}

function dispatchBaseMessage(ticket: any): string {
  const dispatchBase = String(ticket.dispatch?.baseCommit || '').trim();
  return dispatchBase
    ? `the pinned dispatch base commit ${dispatchBase}`
    : 'the pinned dispatch base commit recorded in the dispatch';
}

// Commits a sibling ticket is known to own, so this candidate's range can start after
// them instead of swallowing them.
//
// A sibling's board-authored commit counts as soon as it exists, not only once that
// sibling submits (SQ-277). Sequential committers in one shared tree deadlocked
// otherwise: the later candidate's dispatch-base range swallowed the earlier commit and
// refused outside_scope, while the explicit `--base` remedy refused unrecognized_base, so
// no executor had a route until a sibling submitted — an ordering none of them can see or
// arrange. dispatch.sanctionedCommits is the board's own record of the commits its commit
// tool authored for a held claim, so it carries the same provenance a submission.commit
// does. It stays a boundary once that claim is released: the commit is still in this
// tree's history, and an executor that died after committing must not deadlock the
// siblings it committed in front of. The ancestry and nearest-base guards in
// commitScope.submissionRange still decide which of these a given candidate may start
// from.
function sharedTreeSubmissionBoundaries(slug: string, ticket: any): Array<{ ref: string; commit: string }> {
  if (ticket.dispatch?.sharedTree !== true) return [];
  return store.listTickets(slug).flatMap((candidate: any): Array<{ ref: string; commit: string }> => {
    if (candidate.ref === ticket.ref) return [];
    const submission = candidate.submission;
    const commit = String(submission?.commit || '').trim();
    const liveSubmission = Boolean(commit) && !submission.integratedAt && candidate.status !== 'done';
    const integratedSubmission = Boolean(commit) && Boolean(submission.integratedAt);
    const boundaries = liveSubmission || integratedSubmission ? [{ ref: candidate.ref, commit }] : [];
    const seen = new Set(boundaries.map((boundary) => boundary.commit.toLowerCase()));
    const sanctioned = candidate.dispatch?.sanctionedCommits;
    for (const recorded of Array.isArray(sanctioned) ? sanctioned : []) {
      const sanctionedCommit = String(recorded || '').trim();
      if (!sanctionedCommit || seen.has(sanctionedCommit.toLowerCase())) continue;
      seen.add(sanctionedCommit.toLowerCase());
      boundaries.push({ ref: candidate.ref, commit: sanctionedCommit });
    }
    return boundaries;
  });
}

function submissionRangeRemedy(ticket: any, range: any, gitRef: string): string {
  const reason = String(range.reason || '').trim();
  const pinnedBase = dispatchBaseMessage(ticket);
  const behindRemote: string[] = Array.isArray(range.behindRemote) ? range.behindRemote.map(String).filter(Boolean) : [];
  const approvedBoundary = Array.isArray(range.approvedBoundaries)
    ? range.approvedBoundaries.find((boundary: any) => Array.isArray(range.approvedBases) && range.approvedBases.includes(boundary.commit))
    : null;
  // Never point this remedy at the same base the check just rejected (SQ-184).
  // range.dispatchBaseResubmittable says whether the recorded/pinned dispatch
  // base would itself pass this check if resubmitted as-is; when it would
  // not (the dispatch base has fallen off the integration target, e.g. a
  // release rollback), the only real remedy is a rebase, not "use the pinned
  // base" — that is the exact value that was just refused.
  const unrecognizedBaseRemedy = approvedBoundary
    ? `omit base to select ${approvedBoundary.ref}'s approved boundary ${approvedBoundary.commit} automatically, or pass \`--base ${approvedBoundary.commit}\` to use it explicitly.`
    : range.dispatchBaseResubmittable
      ? `use the recorded ${pinnedBase}; no approved submitted-ticket boundary reaches this candidate.`
      : `the dispatch base is no longer reachable from the current integration target; rebase this worktree onto the current integration target, re-run verify-capture, and resubmit with no base override.`;
  const remedies: Record<string, string> = {
    // SQ-465: the board commit tool pins refs/sidequest/<ticket>, so the remedy is to commit
    // through the board, not to hand-write the ref.
    missing_git_ref: `${gitRef} is missing or does not point to the submitted commit. The board \`commit\` tool pins refs/sidequest/<ticket> to every commit it creates; commit the work through it and submit the hash it returns, omitting gitRef so submit reads that ticket ref. If commit reported reason pin_failed, keep the claim and report that hash to the orchestrator rather than hand-writing the ref.`,
    missing_upstream: `fetch or recreate the recorded integration ref, then resubmit the preserved commit without changing its base.`,
    missing_commit: `preserve the work commit, restore it in this worktree, update ${gitRef}, and resubmit.`,
    // SQ-456: executors are guarded from writing refs/sidequest, so this remedy must not
    // send them there. The board repins the ticket ref itself when an orchestrator capture
    // waiver binds exactly the submitted candidate; anything else is a wrong candidate.
    // SQ-520: submit also repins on its own when the candidate has a passed capture and descends
    // from, or is a content-identical rebase of, the pinned commit, so this remedy names that
    // route first and keeps the waiver for the load-only case.
    tip_mismatch: `${gitRef} points to ${String(range.refTip || 'a different commit')}, not the submitted commit${range.tip ? ` ${range.tip}` : ''}, and the board could not repin it. Do not hand-edit refs/sidequest. Submit repins ${gitRef} itself when the submitted commit has a passed capture of the pinned verifier for this dispatch attempt and either descends from ${String(range.refTip || 'the pinned commit')} (commits made after the pin) or carries exactly its changes rebased onto a newer base, with or without commits on top (the continuation sync's rebase). So: if this is your final candidate, run the pinned verify-capture wrapper on it and resubmit it; if ${gitRef} already names the verified candidate, resubmit that commit instead. A rewrite that changed content (conflict resolution, a squash with new edits) is neither: undo only its last commit with \`git reset --soft HEAD~1\` and recommit through the board \`commit\` tool, which pins ${gitRef} to the new commit, then capture and resubmit that commit. If the capture keeps failing only from host load, keep the claim and ask the orchestrator to post a capture waiver for this candidate, and the board repins ${gitRef} when you resubmit.`,
    missing_recorded_upstream: `fetch the recorded upstream commit, then resubmit the preserved commit without changing its base.`,
    expected_upstream_diverged: `preserve the submission for orchestrator reconciliation; do not replace it by syncing to a branch tip.`,
    unrelated_history: `rebuild only this ticket's work from ${pinnedBase}, update ${gitRef}, and resubmit.`,
    missing_base: `restore the recorded base commit, or rebuild only this ticket's work from ${pinnedBase}, then resubmit.`,
    empty_range: `the submitted commit has no work beyond its base. Submit the commit that contains this ticket's work, or use the explicit no-op closeout when no work was produced.`,
    // SQ-431: a base already on a remote-tracking ref means the local branch
    // is behind, not that the range is broken; recreating intact work there is
    // destructive. Only the genuine case keeps the rebuild remedy.
    base_not_reachable: behindRemote.length
      ? `local ${String(range.integrationBranch || 'integration branch')} is behind ${behindRemote.join(', ')}, which already holds the base. Fast-forward local ${String(range.integrationBranch || 'integration branch')} to it and retry with the same commit and base; do not recreate the work.`
      : `the supplied base no longer reaches the submitted commit. Recreate the ticket work from ${pinnedBase}, preserve only this ticket's commits, update ${gitRef}, and resubmit.`,
    unrecognized_base: unrecognizedBaseRemedy,
    range_changed: `the stored submission range changed. Preserve the original submission for the orchestrator to reconcile; do not replace it by syncing to a branch tip.`,
    no_op_changed: `the stored no-op state changed. Preserve the original submission for the orchestrator to reconcile; do not replace it by syncing to a branch tip.`,
    reconciled_path_diverged: `the already-reconciled path diverged at the integration tip. Preserve the original submission for the orchestrator to reconcile; do not replace it by syncing to a branch tip.`,
    git_error: `preserve the submitted commit and retry once the Git error is resolved; do not change the range merely because the integration tip advanced.`,
  };
  return remedies[reason] || `preserve the submitted commit and inspect the refusal before changing the range. If a new range is necessary, rebuild it from ${pinnedBase}, never from a live branch tip.`;
}

function submissionRangeFailureMessage(ticket: any, range: any, gitRef: string) {
  const reason = String(range.reason || '').trim();
  const validationMessage = String(range.message || '').trim();
  const detail = `${reason}${validationMessage ? `: ${validationMessage}` : ''}`;
  return `submit: refused ${ticket.ref}; ${detail}. Remedy: ${submissionRangeRemedy(ticket, range, gitRef)} A dispatch base behind the integration tip is expected and does not need syncing.`;
}

function uncommittedScopeFailureMessage(ticket: any, paths: string[]) {
  return `submit: refused ${ticket.ref}; uncommitted changes fall inside this ticket's declared scope: ${paths.join(', ')}. Commit these paths, or explain why they are deliberately excluded before resubmitting.`;
}

function submissionRoot(meta: any, worktree: any, commit: string, gitRef: string): string {
  if (worktree == null) return process.cwd();
  try {
    return worktreeRoot(worktree, 'submit');
  } catch (worktreeError: any) {
    const supplied = String(worktree || '').trim();
    if (supplied && fs.existsSync(supplied)) throw worktreeError;
    let repository: string;
    try {
      repository = commitScope.repoRoot(meta.path);
    } catch (repositoryError: any) {
      throw new Error(`submit: worktree is gone and the board repository is unavailable: ${repositoryError?.message || repositoryError}`);
    }
    const preserved = commitScope.preserveCommitRef(repository, commit, gitRef);
    if (!preserved.ok) {
      throw new Error(`submit: worktree is gone and ${commit} is unavailable from the board repository: ${preserved.message || preserved.reason}. Release this ticket to todo for a fresh board dispatch; the board cannot submit a candidate it cannot inspect.`);
    }
    return repository;
  }
}

// SQ-456: before range validation, move the ticket's own ref to the submitted candidate
// when an orchestrator capture waiver binds exactly that candidate. SQ-520: also when the
// candidate has a passed capture of the pinned command for the live dispatch attempt and
// succeeds the pinned commit in Git, either as a descendant (commits made past the pin) or as
// a content-identical rebase onto a newer base (a continuation's briefing sync). Without `by`
// (the submitter, who must hold the claim), for any other ref, or without one of those, nothing
// moves and submissionRange refuses tip_mismatch exactly as before.
function repinSubmissionRef(ticket: any, root: string, commit: string, gitRef: string, by: unknown, upstream?: unknown) {
  if (!by || !ticket?.ref || gitRef !== `refs/sidequest/${ticket.ref}`) return null;
  const repinned = commitScope.repinSubmissionRef(root, gitRef, commit, (tip: string, refTip: string) => {
    if (waivedSubmissionCandidate(ticket, by, tip)) return { basis: 'waiver' };
    const verified = verifiedSubmissionCandidate(ticket, by, tip);
    if (!verified) return null;
    const succession = commitScope.submissionRefSuccession(root, refTip, tip, upstream);
    return succession ? { basis: succession.relation, capture: verified.capture } : null;
  });
  return repinned.moved || !repinned.ok ? repinned : null;
}

function repinBasisText(repin: any): string {
  const basis = String(repin?.approval?.basis || 'waiver');
  if (basis === 'waiver') return 'an orchestrator capture waiver';
  const capture = repin?.approval?.capture ? ` (capture ${repin.approval.capture})` : '';
  return basis === 'descendant'
    ? `a passed capture${capture} on a descendant of the pinned commit`
    : `a passed capture${capture} on a content-identical rebase of the pinned commit`;
}

function collectGitSubmissionFacts(options: any) {
  const { slug, ticket, root, commit, gitRef, base } = options;
  const dispatchTarget = ticket.dispatch && ticket.dispatch.integrationTarget;
  let target: any = null;
  let targetFailure: any = null;
  try {
    target = store.integrationTarget(slug, dispatchTarget || undefined);
  } catch (error: any) {
    const targetName = dispatchTarget && typeof dispatchTarget === 'object'
      ? String(dispatchTarget.upstream || dispatchTarget.branch || 'the recorded integration target')
      : String(dispatchTarget || 'the configured integration target');
    targetFailure = { code: 'integration_target_unavailable', message: `submit: refused ${ticket.ref}; ${boundedSubmissionText((error && error.message) || String(error))}. Remedy: Fetch or recreate ${targetName}, then resubmit the preserved candidate.`, retryable: true };
  }
  // The rebase test measures both commits from the integration line, so the target resolves first.
  const repin = repinSubmissionRef(ticket, root, commit, gitRef, options.by, target?.upstream);
  const dispatchBase = String(ticket.dispatch?.baseCommit || '').trim() || null;
  // SQ-287. A ticket that names its base (SQ-286: an open pull request's branch, say) was forked
  // from that commit, and the dispatch recorded what the name resolved to. Without this the
  // candidate had no route: its default range ran from the integration target and swallowed the
  // PR's own commits (outside_scope), while `--base <PR head>` refused unrecognized_base because
  // the PR head is not on the integration target. The recorded commit is the boundary: the
  // default range starts there and an explicit base naming it is approved, so scope is checked
  // over base..candidate only. A live re-resolution of the branch name is deliberately not
  // trusted here; the recorded commit is the one the worktree actually started from.
  const namedBase = String(ticket.dispatch?.baseRef?.commit || '').trim() || null;
  const approvedBoundaries = sharedTreeSubmissionBoundaries(slug, ticket);
  const boundaryCommits = approvedBoundaries.map((boundary: { ref: string; commit: string }) => boundary.commit);
  const calculatedRange = target
    ? commitScope.submissionRange(root, {
      commit,
      gitRef,
      upstream: target.upstream,
      integrationBranch: target.branch,
      base,
      // Purely a remedy diagnostic (SQ-184): tells submissionRange whether
      // the ticket's recorded dispatch base is itself still reachable from
      // the current integration target, independent of dispatchBase/
      // allowedBases below (which stay gated by sharedTree exactly as
      // before, since those also affect the accepted-submission base
      // selection and must not change behavior for isolated worktrees).
      ...(dispatchBase ? { pinnedBase: dispatchBase } : {}),
      ...(ticket.dispatch?.sharedTree === true
        ? {
          ...(dispatchBase ? { dispatchBase } : {}),
          allowedBases: [...(dispatchBase ? [dispatchBase] : []), ...boundaryCommits],
          baseCandidates: boundaryCommits,
        }
        : namedBase
          ? { dispatchBase: namedBase, allowedBases: [namedBase] }
          : ticket.dispatch?.sharedTree !== false && dispatchBase
            ? { dispatchBase, allowedBases: [dispatchBase] }
            : { allowedBases: [] }),
    })
    : null;
  const range = calculatedRange && !calculatedRange.ok
    ? Object.assign({}, calculatedRange, { approvedBoundaries })
    : calculatedRange;
  const scope = ticketCommitScope(slug, ticket);
  const requirements: any[] = targetFailure ? [targetFailure] : [];
  const surfaces: any = { declared: scope, admitted: scope, changed: range?.ok ? range.changedPaths : [], pending: [] };
  const excludedScopePaths: Array<{ path: string; owners: string[] }> = [];
  if (!range?.ok) {
    const repinFailure = repin && !repin.ok
      ? ` The board found ${repinBasisText(repin)} for ${repin.to} but could not repin ${gitRef} from ${repin.from}: ${boundedSubmissionText(String(repin.message || repin.reason))}. Keep the claim and resubmit; if it repeats, comment this refusal for the orchestrator.`
      : '';
    surfaces.diagnostic = { code: range?.reason || 'integration_target_unavailable', message: `${range ? submissionRangeFailureMessage(ticket, range, gitRef) : targetFailure.message}${repinFailure}`, retryable: true };
  } else {
    const pending = commitScope.scopedWorkPending(root, scope, { base: range.base });
    if (!pending.ok) {
      requirements.push({ code: pending.reason, message: `submit: could not inspect the declared scope in ${root}: ${pending.message || pending.reason}`, retryable: true });
    } else if (ticket.dispatch?.sharedTree !== true) {
      surfaces.pending = pending.working;
    } else {
      // The commit tool already leaves these paths out of this ticket's commit (SQ-276), so
      // demanding they be committed here is a refusal with no legal action behind it: the
      // board widened this scope itself, and sweeping a sibling's file into the commit is
      // exactly what the commit gate prevents. Attribute them instead and report them the
      // way closeout already reports shared-tree working paths (SQ-277). Isolated
      // worktrees keep the unfiltered surface: one executor owns the whole checkout, so
      // nothing uncommitted in it is foreign.
      const foreign = store.foreignCommitPaths(slug, ticket, root);
      const foreignOwners = new Map<string, string[]>(Object.entries(foreign.owners || {})
        .map(([file, owners]: [string, any]) => [commitScope.scopeKey(file), Array.isArray(owners) ? owners : []]));
      const retained: string[] = [];
      for (const file of pending.working) {
        const owners = foreignOwners.get(commitScope.scopeKey(file));
        if (owners) excludedScopePaths.push({ path: file, owners });
        else retained.push(file);
      }
      surfaces.pending = retained;
    }
    const scopedRange = commitScope.validateCommitRangeScope(root, range.commits, scope);
    if (!scopedRange.ok) {
      surfaces.diagnostic = {
        code: scopedRange.reason,
        message: scopedRange.reason === 'missing_scope'
          ? `submit: ${ticket.ref} has no declared file scope, so its range cannot be admitted for integration.`
          : scopedRange.reason === 'outside_scope'
            ? `submit: refused ${ticket.ref}; submitted range changes paths outside its declared scope: ${scopedRange.outside.join(', ')}. Request scope only for work this ticket owns with: ${store.scopeExpansionCommand(ticket, scopedRange.outside)}. Commit only approved scope; never stash, revert, or include foreign paths.`
            : `submit: could not inspect ${commit} from ${root}: ${scopedRange.message || scopedRange.reason}.`,
        retryable: true,
      };
    }
    const missingFragment = missingReleaseFragment(root, ticket.ref, scopedRange.paths || range.changedPaths);
    if (missingFragment) requirements.push({ code: 'missing_release_fragment', message: missingReleaseFragmentMessage(ticket.ref, missingFragment.fragmentPath, missingFragment.plugins), retryable: true });
  }
  const duplicate = range?.ok
    ? ticket.dispatch?.sharedTree === true
      ? approvedBoundaries.find((boundary: { ref: string; commit: string }) => range.commits.includes(boundary.commit)) || null
      // A review-rejected candidate is parked, never integrated, and a repair is expected
      // to branch from it and carry its range forward — supersede_submission already
      // requires the repair's delivery to cover every original path. Counting it as a
      // duplicate source forced an undocumented squash, so it is excluded here (SQ-304).
      : store.submissionsPayload(slug).tickets
        .filter((entry: any) => entry.ref !== ticket.ref && entry.submission?.review?.outcome !== 'rejected')
        .find((entry: any) => (Array.isArray(entry.submission.commits) && entry.submission.commits.length ? entry.submission.commits : [entry.submission.commit]).some((entryCommit: any) => range.commits.includes(entryCommit)))
    : null;
  return {
    target,
    range,
    scope,
    ...(repin ? { repin } : {}),
    admissionFacts: {
      admittedScope: store.executionScope(slug, ticket),
      scope,
      baseline: range?.ok
        ? { candidateExists: true, containsCandidate: true }
        : { candidateExists: false, containsCandidate: false, diagnostic: surfaces.diagnostic },
      surfaces,
      duplicate: duplicate
        ? {
          identity: duplicate.ref,
          diagnostic: {
            code: 'duplicate_submission',
            message: ticket.dispatch?.sharedTree === true
              ? `submit: refused ${ticket.ref}; its range includes submitted sibling ${duplicate.ref}'s candidate ${duplicate.commit}. Use the approved boundary with \`--base ${duplicate.commit}\`, or omit base to select the newest approved boundary automatically.`
              : `submit: refused ${ticket.ref}; its range includes commit(s) already submitted by ${duplicate.ref}.`,
            retryable: false,
          },
        }
        : { identity: null },
      requirements,
      excludedScopePaths,
    },
  };
}

const tools: ToolDefinition[] = [
  {
    name: 'claim',
    description: 'Claim before work; routed work needs executor and token file. direct:true needs an inline-safe reason.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        project: PROJECT_PROP,
        by: { type: 'string', description: 'Unique per-worker id (e.g. claude-<8 hex>).' },
        effort: { type: 'string', enum: store.VALID_EFFORTS },
        executor: { type: 'string', description: 'Exact executor name from the dispatch.' },
        tokenFile: { type: 'string', description: 'Dispatched token-file path.' },
        direct: { type: 'boolean', description: 'Inline-safe exception; requires a recorded reason.' },
        reason: { type: 'string', description: 'Inline-safe rationale (20+ chars, required with direct:true).' },
        force: { type: 'boolean', description: 'Operator-only exceptional authority. Never use to take over a live claim; pulse, observe terminal evidence, salvage, and release the exact claim first.' },
        session: { type: 'string' },
      },
      required: ['ref', 'by'],
    },
    handler(args) {
      const { slug, meta } = resolveProject(args.project);
      const by = requireBy(args, 'claim');
      const res = store.claimTicket(slug, args.ref, by, { force: !!args.force, direct: !!args.direct, reason: args.reason, tokenFile: args.tokenFile, executor: args.executor, effort: args.effort, source: 'mcp', sessionId: sessionOf(args), requireBoundAgent: true });
      if (!res.ok) res.message = res.reason === 'executor_mismatch'
        ? claimRefusalMessage(res.reason, args.ref, res.ticket || res.claim, meta.path)
        : res.message || claimRefusalMessage(res.reason, args.ref, res.ticket || res.claim, meta.path);
      return mutationAck(slug, res);
    },
  },
  {
    name: 'checkpoint',
    description: 'Record a verified live review candidate without releasing the claim or ending the dispatch. Use the returned checkpoint id in linked review findings. A commit checkpoint is also the board-owned backup: it pins the commit at refs/sidequest-backup/<REF>/<UTC stamp> with a reflog (returned as checkpoint.backupRef), and closure prunes it once the ticket is done. Never hand-create backup refs under refs/sidequest/.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        project: PROJECT_PROP,
        by: { type: 'string' },
        commit: { type: 'string', pattern: '^[0-9a-fA-F]{7,64}$', description: 'Also pinned at refs/sidequest-backup/<REF>/<stamp>.' },
        worktree: { type: 'string', description: 'Absolute path to the verified candidate worktree.' },
        verify: { type: 'string', minLength: 1, maxLength: 4000, description: 'Verification command and result evidence.' },
        ttlMinutes: { type: 'integer', minimum: 1, maximum: store.MAX_CHECKPOINT_TTL_MIN },
      },
      required: ['ref', 'by', 'verify'],
      anyOf: [
        { required: ['commit'] },
        { required: ['worktree'] },
      ],
    },
    handler(args) {
      const { slug } = resolveProject(args.project);
      const by = requireBy(args, 'checkpoint');
      const res = store.checkpointTicket(slug, args.ref, by, {
        commit: args.commit,
        worktree: args.worktree,
        verify: args.verify,
        ttlMinutes: args.ttlMinutes,
        source: 'mcp',
      });
      return mutationAck(slug, res, res.ok ? { checkpoint: res.checkpoint, commentId: res.comment.id } : null);
    },
  },
  {
    name: 'sweepClaims',
    description: 'Audit residual reclaimable claims. Observed terminal executor failures release their exact claim immediately; this only handles unobserved idle/abandoned backstops and missing worktrees. Returns skipped[]: every claim it left alone, which threshold governed it, and its board-quiet time — a dispatched or verifying claim is governed by the abandon backstop, not the idle one.',
    inputSchema: {
      type: 'object',
      properties: { project: PROJECT_PROP },
    },
    handler(args) {
      const { slug, meta } = resolveProject(args.project);
      return store.sweepStaleClaims({ project: slug, source: 'mcp' });
    },
  },
  {
    name: 'next',
    description: 'Atomically claim the top-priority available ticket. Filter by resolved model and/or category ID. Returns ok:false reason:empty when nothing is claimable.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_PROP,
        by: { type: 'string' },
        model: { type: 'string', description: 'Filter to a resolved Claude runtime or discovered Codex model slug.' },
        category: { type: 'string', description: 'Filter to a category ID.' },
        priority: { type: 'string', enum: store.VALID_PRIORITY },
        direct: { type: 'boolean', description: 'Inline-safe exception; requires a recorded reason.' },
        reason: { type: 'string', description: 'Inline-safe rationale (20+ chars, required with direct:true).' },
        session: { type: 'string' },
      },
      required: ['by'],
    },
    handler(args) {
      const { slug, meta } = resolveProject(args.project);
      const by = requireBy(args, 'next');
      requireKnownModelFilter('next', args.model);
      const res = store.claimNext(slug, by, { priority: args.priority, model: args.model, category: args.category, direct: !!args.direct, reason: args.reason, source: 'mcp', sessionId: sessionOf(args) });
      if (!res.ok) res.message = claimRefusalMessage(res.reason, res.ticket && res.ticket.ref || 'next ticket', res.ticket || res.claim);
      return mutationAck(slug, res, res.ok ? { claim: res.ticket.claim } : null);
    },
  },
  {
    name: 'done',
    description: 'Finish. A readonly last dispatch closes without a submission; a clean writable scope needs externalDeliverable:true plus a current-attempt pinned verify-capture.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        project: PROJECT_PROP,
        by: { type: 'string' },
        model: { type: 'string', description: 'Concrete runtime model that actually worked this ticket (provenance).' },
        effort: { type: 'string', enum: store.VALID_EFFORTS },
        body: { type: 'string', description: 'Final report stored as the completion comment.' },
        session: { type: 'string' },
      },
      required: ['ref', 'by', 'body'],
    },
    handler(args) {
      const { slug, meta } = resolveProject(args.project);
      const by = requireBy(args, 'done');
      const body = requiredFinalReport(args, 'done');
      const ticket = store.getTicket(slug, args.ref);
      const model = requireKnownModel('done', args.model, ticket);
      const opts = { source: 'mcp', model, effort: args.effort, body, sessionId: sessionOf(args) };
      let res = store.completeTicket(slug, args.ref, by, opts);
      if (!res.ok && ['submission_required', 'empty_declared_scope'].includes(res.reason)) {
        const noOp = provenNoOpCloseout(slug, res.ticket);
        if (noOp.ok) {
          res = store.completeTicket(slug, args.ref, by, Object.assign({}, opts, {
            cleanDeclaredScope: true,
            completionProvenance: {
              purpose: 'external-deliverable',
              externalDeliverable: {
                declared: true,
                worktree: noOp.worktree,
                candidate: noOp.candidate,
                verification: noOp.verification,
                capture: noOp.capture,
              },
            },
          }));
        } else {
          res.message = `${res.message} ${noOp.detail}`;
        }
      }
      if (res.ok) closeDispatchExecutor(ticket);
      return mutationAck(slug, res, res.ok ? pruneDoneBackupRefs(slug, meta.path) : null);
    },
  },
  {
    name: 'groomClose',
    description: 'Close with evidence. Delivery uses the ticket\'s prepared integration target when recorded, even if the board target or checkout changed later. A pending candidate requires verified delivery, which reconciles the delivered commit against the candidate without checking sibling declared scope. Work that landed by rebase, cherry-pick, fold, or with later edits is accepted as proven equivalent: patch_equivalent when every candidate patch is on the target, or landed_diff_equivalent when the candidate diff is present in the named landingCommits. When neither proves it, deliveryMethod "attested" with landingCommits reachable from the target that touch a candidate path records an attested, not verified, delivery. Only then, for work that never landed, abandonSubmission: true records discard. An unlaunched prepared dispatch is recorded abandoned.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        project: PROJECT_PROP,
        by: { type: 'string' },
        reason: { type: 'string' },
        integration: { type: 'boolean' },
        deliveryCommit: { type: 'string', pattern: '^[0-9a-fA-F]{7,64}$', description: 'Delivered source commit reachable from this ticket\'s prepared integration target, or pinned working-tree candidate.' },
        deliveryInteractionCommit: { type: 'string', pattern: '^[0-9a-fA-F]{7,64}$', description: 'A reviewed merged-tree interaction after deliveryCommit, limited to submitted candidate paths.' },
        deliveryMethod: { type: 'string', enum: ['reset', 'working-tree', 'manual', 'attested'], description: 'reset, working-tree, or manual for a non-reachable pinned candidate; attested (orchestrator only, last resort) records landingCommits on the target as an attested delivery.' },
        landingCommits: { type: 'array', items: { type: 'string' }, description: 'Commits on this ticket\'s prepared integration target that carried the candidate\'s work (rebase, cherry-pick, fold, or landing then later edits). Each must be reachable from the target, on a remote-mode board from the remote\'s live tip, and they must touch a candidate path.' },
        abandonSubmission: { type: 'boolean', description: 'Retire a candidate that never landed; refused while it is reachable from this ticket\'s prepared integration target.' },
        recoveryEvidence: { type: 'string', description: 'Terminal-agent evidence to recover an unclaimed prepared, launched, or bound dispatch; recorded but not applied after a terminal dispatch.' },
      },
      required: ['ref', 'by', 'reason'],
    },
    async handler(args) {
      const { slug, meta } = resolveProject(args.project);
      const by = requireBy(args, 'groomClose');
      const reason = String(args.reason || '').trim();
      if (!reason) throw new Error('groomClose: reason is required.');
      const ticket = store.getTicket(slug, args.ref);
      let completionReason = reason;
      if (args.recoveryEvidence) {
        const recovered = store.clearUnclaimedDispatch(slug, args.ref, { by, evidence: args.recoveryEvidence });
        const terminalDispatch = Boolean(ticket && (!ticket.dispatchNonce || ticket.dispatch?.terminalAt));
        if (!recovered.ok && !terminalDispatch) return mutationAck(slug, recovered);
        if (!recovered.ok) completionReason = `${reason} Recovery evidence recorded after the terminal dispatch: ${args.recoveryEvidence}`;
      }
      const purpose = args.integration ? 'integration' : args.abandonSubmission ? 'grooming' : args.deliveryCommit ? 'delivery' : 'grooming';
      const res = store.completeTicketAsControlPlane(slug, args.ref, {
        by,
        reason: completionReason,
        purpose,
        abandonSubmission: args.abandonSubmission === true,
        deliveryCommit: args.deliveryCommit,
        deliveryInteractionCommit: args.deliveryInteractionCommit,
        deliveryMethod: args.deliveryMethod,
        landingCommits: args.landingCommits,
      });
      if (res.ok) closeDispatchExecutor(ticket);
      if (res.ok && args.integration) {
        // Advance before sweeping: a local integration branch that just moved
        // makes this ticket's worktree reachable, which the sweep collects on.
        try {
          const integrationTarget = store.integrationTarget(slug);
          res.integrationBranch = await worktrees.advanceIntegrationBranch(meta.path, {
            integrationTarget,
            submissionCommit: res.ticket.submission ? res.ticket.submission.commit : null,
            submissionWorktree: res.ticket.submission ? res.ticket.submission.worktree : null,
          });
          res.worktreeSweep = await worktrees.sweep(meta.path, store.worktreeGcTickets(), {
            execute: true,
            currentPath: store.nearestRepoRoot(process.cwd()),
            integrationTarget,
            ticketRef: res.ticket.ref,
          });
        } catch (error: any) {
          res.worktreeSweep = { failures: [{ path: null, message: (error && error.message) || String(error) }] };
        }
      }
      return mutationAck(slug, res, res.ok
        ? Object.assign({ completion: res.ticket.completion }, integrationBranchAck(res.integrationBranch), pruneDoneBackupRefs(slug, meta.path))
        : null);
    },
  },
  {
    name: 'release',
    description: 'Release a held claim, or surrender this worker’s token-validated unbound dispatch with kind technical_blocker. Use kind oracle with an oracle ask to park it as awaiting-oracle for a human verdict, then exit. The oracle handoff stays visible while the ticket remains awaiting-oracle. Kind question parks it awaiting-user on its open ask questions once no independent work remains. The control plane reclaims a dead executor’s claim with force:true under its own by, never the holder’s id.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        project: PROJECT_PROP,
        by: { type: 'string' },
        reason: { type: 'string' },
        kind: { type: 'string', enum: ['technical_blocker', 'contradiction', 'oracle', 'handback', 'question'] },
        command: { type: 'string', description: 'Required for blocker/contradiction.' },
        exitCode: { type: 'integer' },
        outputTail: { type: 'string', description: 'Required blocker/contradiction output.' },
        oracle: { type: 'string' },
        candidate: { type: 'string' },
        deliverable: { type: 'string' },
        force: { type: 'boolean', description: 'Take over another holder’s claim under your own by. Requires a reason naming the death evidence; records claimRelease.kind "forced" with takenFrom.' },
        status: { type: 'string', enum: store.VALID_STATUS },
        session: { type: 'string' },
      },
      required: ['ref', 'by'],
    },
    handler(args) {
      const { slug, meta } = resolveProject(args.project);
      const by = requireBy(args, 'release');
      const reason = requiredReleaseReason(args);
      const ticket = store.getTicket(slug, args.ref);
      const evidence = store.technicalBlockerRelease(Object.assign({}, args, { releaseKind: args.kind }));
      if (!evidence.ok) return mutationAck(slug, { ok: false, ticket, reason: evidence.reason, message: evidence.message });
      const res = store.releaseTicket(slug, args.ref, by, {
        // Takeover only. CLI `--force` additionally bypasses the done guard and
        // drops a parked candidate; reclaiming a dead executor's claim must not
        // quietly do either of those.
        forceClaimTakeover: args.force === true,
        status: args.kind === 'oracle' ? 'awaiting-oracle' : args.kind === 'question' ? 'awaiting-user' : args.status,
        oracle: args.oracle,
        candidate: args.candidate,
        deliverable: args.deliverable,
        releaseComment: { by, body: store.releaseCommentBody(reason, evidence.evidence), kind: 'comment', source: 'mcp' },
        releaseKind: evidence.releaseKind,
        releaseReason: reason,
        releaseEvidence: evidence.evidence,
        source: 'mcp',
        sessionId: sessionOf(args),
      });
      if (res.ok) closeDispatchExecutor(ticket);
      return mutationAck(slug, res);
    },
  },
  {
    name: 'verdict',
    description: 'Record an oracle verdict. An accepted verdict for a readonly bound review released with kind oracle closes that review as done and stores the verdict as its completion comment.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        project: PROJECT_PROP,
        text: { type: 'string' },
        outcome: { type: 'string', enum: ['accepted', 'rejected', 'inconclusive'] },
        why: { type: 'string' },
        constraint: { type: 'string' },
      },
      required: ['ref', 'text', 'outcome'],
    },
    handler(args) {
      const { slug } = resolveProject(args.project);
      const result = store.applyExperimentVerdict(slug, args.ref, {
        text: args.text,
        outcome: args.outcome,
        why: args.why,
        constraint: args.constraint,
      });
      if (result.ok && !result.completionComment) {
        store.addComment(slug, args.ref, {
          by: 'oracle',
          body: `Oracle verdict (${args.outcome}): ${args.text}`,
          kind: 'comment',
          source: 'mcp',
        });
      }
      return mutationAck(slug, result);
    },
  },
  {
    name: 'scopeRequest',
    description: 'Request scope and receive an immediate ruling. Granted paths take effect immediately for hook write enforcement and commit admission. A foreign .release/unreleased/*.md fragment always refuses because only this ticket’s fragment is writable.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        project: PROJECT_PROP,
        by: { type: 'string' },
        files: { type: 'array', items: { type: 'string' }, minItems: 1 },
      },
      required: ['ref', 'by', 'files'],
    },
    handler(args) {
      const { slug } = resolveProject(args.project);
      const by = requireBy(args, 'scopeRequest');
      const res = store.requestScope(slug, args.ref, by, args.files, { source: 'mcp' });
      const changed = res.ok ? {
        covered: res.covered || [],
        approved: res.approved || [],
        refused: res.refused || [],
        autoApproved: !!res.autoApproved,
        state: res.state,
        effectiveScope: res.resolution?.effectiveScope,
        resolution: res.resolution || null,
        ...(res.message ? { message: res.message } : {}),
        ...(res.state === 'refused' ? {
          instruction: 'Commit in-scope work, then release with kind "handback" and name the refused paths.',
        } : {}),
      } : null;
      return mutationAck(slug, res, changed);
    },
  },
  {
    name: 'commit',
    description: 'Commit only what a claimed ticket changed in an explicit local git worktree. Returns the hash; in-scope paths it never wrote, another live claim\'s included, are left alone and named. Repositories whose root DCO, CONTRIBUTING.md, or AGENTS.md asks for a Signed-off-by trailer or git commit -s receive --signoff.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        project: PROJECT_PROP,
        by: { type: 'string' },
        message: { type: 'string' },
        worktree: { type: 'string', description: 'Absolute path to this executor’s git worktree root.' },
      },
      required: ['ref', 'by', 'message', 'worktree'],
    },
    handler(args) {
      const { slug, meta } = resolveProject(args.project);
      const by = requireBy(args, 'commit');
      const message = requiredText(args, 'message', 'commit');
      const ticket = store.getTicket(slug, args.ref);
      if (!ticket) throw new Error(`commit: no ticket "${args.ref}" in ${meta.name}.`);
      if (!ticket.claim || ticket.claim.by !== by) {
        const released = !ticket.claim && ticket.claimRelease
          ? ` ${store.autoReleasedClaimMessage(ticket.ref, ticket.claimRelease)}`
          : '';
        return mutationAck(slug, { ok: false, ticket, reason: 'not_owner', message: `commit: ${ticket.ref} must be claimed by "${by}" before committing.${released}` });
      }
      const root = worktreeRoot(args.worktree, 'commit');
      if (ticket.dispatch && ticket.dispatch.sharedTree === false) {
        const location = commitScope.linkedWorktree(root);
        if (!location.ok || !location.linked) {
          return mutationAck(slug, {
            ok: false,
            ticket,
            reason: 'worktree_isolation',
            message: `commit: refused ${ticket.ref}; this dispatch requires a linked worktree. Do not commit in the shared tree. Report that the executor lost its worktree to the orchestrator and re-dispatch.`,
          });
        }
      }
      const scope = ticketCommitScope(slug, ticket);
      const outsideWorktree = commitScope.validateRelativeScopes(scope).outside;
      if (outsideWorktree.length) {
        return mutationAck(slug, {
          ok: false,
          ticket,
          reason: 'outside_scope',
          message: `commit: refused ${ticket.ref}; declared paths are outside the repo worktree: ${outsideWorktree.join(', ')}. A different control-plane identity must run \`sidequest update ${ticket.ref} --files <in-repo-paths>\` to drop the stale path. For genuine non-repo output, release and reclassify as non-repo/artifact work; otherwise declare in-repo paths and dispatch again.`,
        });
      }
      const foreignFragments = commitScope.foreignReleaseFragmentPaths(
        root,
        ticket.ref,
        rejectedRelatedReleaseFragments(slug, ticket),
      );
      if (foreignFragments.length) {
        return mutationAck(slug, {
          ok: false,
          ticket,
          reason: 'outside_scope',
          message: foreignReleaseFragmentRefusal('commit', slug, ticket, foreignFragments),
        });
      }
      const foreign = store.foreignCommitPaths(slug, ticket, root);
      const result = commitScope.commitScoped(root, message, scope, { excludePaths: foreign.paths });
      if (!result.ok) {
        const message = result.reason === 'missing_scope'
          ? `commit: ${ticket.ref} has no declared file scope.`
          : result.reason === 'outside_scope'
            ? `commit: refused ${ticket.ref}; commit contains paths outside its declared scope: ${(result.outside || []).join(', ')}. Expand scope with: ${store.scopeExpansionCommand(ticket, result.outside)}`
            : result.reason === 'no_existing_scope'
              ? `commit: ${ticket.ref} has no declared paths that exist in this worktree. Missing: ${(result.missingScopes || []).join(', ')}.`
              : result.reason === 'no_own_changes'
                ? `commit: refused ${ticket.ref}; every changed path in its commit scope belongs to someone else, so the commit would carry only work this ticket did not make: ${store.foreignCommitPathsMessage(foreign)}. A directory scope entry is a Git pathspec, so a widened scope covers paths this ticket never touched; it never makes them its own. Edit the files this ticket owns and commit again, or release with kind "handback" naming those paths.`
                : `commit: git failed: ${result.message || result.reason}`;
        return mutationAck(slug, { ok: false, ticket, reason: result.reason, message });
      }
      store.touchClaim(slug, ticket.ref, by); // committing is proof of life; keep the backstop honest
      const warnings: string[] = [];
      // Without this the executor's own commit reads as baseline drift and revokes its write lease, so
      // submit's release-fragment requirement becomes unsatisfiable from inside the claim (SQ-2182).
      const sanctioned = store.recordSanctionedCommit(slug, ticket.ref, { by, commit: result.commit });
      if (!sanctioned.ok && sanctioned.reason !== 'no_dispatch') warnings.push(store.unrecordedSanctionedCommitWarning(sanctioned.reason));
      if (result.unscopedPaths.length) {
        const comment = store.addComment(slug, ticket.ref, { by, body: outOfScopeComment(result.unscopedPaths), kind: 'comment', source: 'mcp' });
        if (!comment.ok) warnings.push(`out-of-scope paths weren't recorded: ${comment.reason}`);
      }
      // Silence is what made the sweep invisible: the executor saw ok:true and an empty
      // unscopedPaths while another ticket's file left its working tree (SQ-276).
      if (result.excludedPaths?.length) warnings.push(`left out of this commit; they are inside its scope but not its work: ${store.foreignCommitPathsMessage(foreign)}`);
      // SQ-465: submit defaults gitRef to refs/sidequest/<ticket>, so the board pins it here rather
      // than leaving an executor to hand-write it. Git already holds the commit, so a failed pin
      // is reported loudly with the hash instead of reading as success or losing the work.
      const pinned = commitScope.pinTicketCommitRef(root, ticket.ref, result.commit);
      if (!pinned.ok) {
        return {
          ...mutationAck(slug, {
            ok: false,
            ticket,
            reason: 'pin_failed',
            message: `commit: created ${result.commit} for ${ticket.ref}, but the board could not pin ${pinned.gitRef} to it: ${pinned.message || pinned.reason}. The commit is safe at HEAD in ${root}; do not recommit it. Keep the claim, comment this hash on the ticket, and report the pin failure to the orchestrator; submit needs ${pinned.gitRef} to name ${result.commit}.`,
          }),
          commit: result.commit,
          gitRef: pinned.gitRef,
          ...(result.excludedPaths?.length ? { excludedPaths: result.excludedPaths } : {}),
          ...(warnings.length ? { warnings } : {}),
        };
      }
      return mutationAck(slug, { ok: true, ticket }, {
        commit: result.commit,
        gitRef: pinned.gitRef,
        ...(result.excludedPaths?.length ? { excludedPaths: result.excludedPaths } : {}),
        ...(warnings.length ? { warnings } : {}),
      });
    },
  },
  {
    name: 'rework',
    description: 'Reject an unbound submission for repair; preserve its candidate and evidence until a replacement submits. Only the submitted candidate owner can reject it. A candidate bound to a review is locked: this call refuses without writing, whatever by or reviewRef says. Record a failed review as evidence on the review ticket and release it with kind oracle. When that oracle accepts the defect conclusion, Sidequest records the bound candidate as rejected; only an integrated repair can then supersede it.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        project: PROJECT_PROP,
        by: { type: 'string', description: 'The submission owner (submission.by), not the reviewer.' },
        review: { type: 'string', maxLength: store.REJECTION_REVIEW_MAX, description: 'Longer evidence goes in a comment.' },
        reviewRef: { type: 'string', description: 'Accepted for compatibility and ignored; it grants no authority over a bound candidate.' },
        reason: { type: 'string', maxLength: store.REJECTION_REASON_MAX },
      },
      required: ['ref', 'by', 'review', 'reason'],
    },
    handler(args) {
      const { slug } = resolveProject(args.project);
      const by = requireBy(args, 'rework');
      return mutationAck(slug, store.reworkSubmission(slug, args.ref, {
        by,
        review: args.review,
        reason: args.reason,
        source: 'mcp',
      }));
    },
  },
  {
    name: 'submit',
    description: 'Submit a verified Git range or immutable source revision for integration and release the claim. A declared command verifier requires the completed verify-capture identity produced by the dispatched wrapper, bound to this ticket, exact command, and submitted candidate. Retyping the command or prose is not execution evidence; rerun the wrapper after the final commit when the capture is missing or stale. Manual and attestation verifiers retain their existing evidence contracts. Source revisions are accepted only when the registered project path is outside Git; provide changedSurfaces and verifier evidence instead of commit, base, gitRef, or worktree. At registration, Sidequest persists the project adapter: non-Git projects use filesystem-snapshot revisions, whose source must be "filesystem-snapshot" and whose value must match the current project snapshot. The server resolves existence and baseline-membership facts from that persisted adapter; callers cannot supply them. A retry checkpoint supplies immutable candidate fields and verifier evidence when only corrected capability evidence is available. body carries the final report. To bounce an unbound candidate back for repair, use rework; a review-bound candidate cannot be rejected by any route.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        project: PROJECT_PROP,
        by: { type: 'string' },
        commit: { type: 'string' },
        sourceRevision: {
          type: 'object',
          description: 'Immutable non-Git project revision.',
          properties: {
            source: { type: 'string' },
            value: { type: 'string' },
            observedAt: { type: 'string' },
          },
          required: ['source', 'value', 'observedAt'],
        },
        changedSurfaces: { type: 'array', items: { type: 'string' }, description: 'Declared project surfaces changed by a source revision.' },
        projectCapabilities: {
          type: 'object',
          description: 'Available non-Git execution adapters. Git capability and source-revision facts are resolved by the server and cannot be supplied by the caller.',
          properties: {
            process: { type: 'boolean' },
            worktree: { type: 'boolean' },
            review: { type: 'boolean' },
          },
        },
        base: { type: 'string', description: 'Optional prior submitted or integrated commit to exclude from this submission range. Set it equal to commit for a verified no-op submission.' },
        verify: { type: 'string' },
        gitRef: { type: 'string', description: 'Usually omit: it defaults to refs/sidequest/<ref>, which the board commit tool pins to every commit it makes. The board resolves the stored ref later in its own checkout, so a worktree-relative name (HEAD, @, ORIG_HEAD and other *_HEAD, refs/worktree/*, refs/bisect/*, or any name outside refs/ except a full commit hash) is never stored: submit stores refs/sidequest/<ref> instead, creating it at commit when it is missing. An existing refs/sidequest/<ref> naming another commit is moved to the submitted commit only when that commit has a passed capture of the pinned verifier for this dispatch attempt and descends from the pinned commit or is a content-identical rebase of it, or when an orchestrator capture waiver binds it; otherwise submit refuses tip_mismatch.' },
        worktree: { type: 'string', description: 'Absolute path to this executor’s git worktree root. Required for isolated worktrees.' },
        body: { type: 'string', description: 'Final report: paths, verification, and skips.' },
        session: { type: 'string' },
        clear: { type: 'boolean', description: 'Drop a pending submission only after an integration bounce. Use rework to bounce an unbound candidate; a review-bound candidate refuses both.' },
        status: { type: 'string', enum: store.VALID_STATUS, description: 'With clear:true, move the ticket to this status (usually "todo") in the same step.' },
        force: { type: 'boolean', description: 'Allow the existing submitted candidate owner to replace their own pending submission without a claim. Never authorizes a foreign submit or rejection.' },
      },
      required: ['ref', 'by'],
    },
    handler(args) {
      const { slug, meta } = resolveProject(args.project);
      const by = requireBy(args, 'submit');
      if (args.clear) {
        const res = store.clearSubmission(slug, args.ref, {
          by,
          status: args.status,
          source: 'mcp',
        });
        return mutationAck(slug, res);
      }
      const body = requiredFinalReport(args, 'submit');
      const ticket = store.getTicket(slug, args.ref);
      if (!ticket) throw new Error(`submit: no ticket "${args.ref}" in ${meta.name}.`);
      if (args.sourceRevision && args.commit) {
        throw new Error('submit: pass exactly one of commit or sourceRevision.');
      }
      const retryCandidate = ticket.submissionRetry?.candidate;
      const hydratedSourceRevision = retryCandidate
        ? (retryCandidate.source === 'git' ? null : retryCandidate)
        : args.sourceRevision;
      if (hydratedSourceRevision) {
        const adapterFacts = store.sourceRevisionAdapterFacts(slug, hydratedSourceRevision, sourceRevisionBaseline(ticket));
        const res = store.submitTicket(slug, args.ref, by, {
          sourceRevision: hydratedSourceRevision,
          changedSurfaces: retryCandidate ? ticket.submissionRetry?.changedSurfaces : args.changedSurfaces,
          projectCapabilities: args.projectCapabilities,
          ...(adapterFacts ? { admissionFacts: adapterFacts } : {}),
          verify: args.verify,
          force: args.force === true,
          submissionComment: { body, by, kind: 'comment', source: 'mcp' },
          source: 'mcp',
          sessionId: sessionOf(args),
        });
        if (res.ok) closeDispatchExecutor(ticket);
        return mutationAck(slug, res);
      }
      if (retryCandidate && !args.sourceRevision && !args.commit) {
        const res = store.submitTicket(slug, args.ref, by, {
          projectCapabilities: args.projectCapabilities,
          verify: args.verify,
          force: args.force === true,
          submissionComment: { body, by, kind: 'comment', source: 'mcp' },
          source: 'mcp',
          sessionId: sessionOf(args),
        });
        if (res.ok) closeDispatchExecutor(ticket);
        return mutationAck(slug, res);
      }
      const commit = requiredText(args, 'commit', 'submit');
      if (!/^[0-9a-f]{7,64}$/i.test(commit)) {
        throw new Error(`invalid commit "${commit}" — pass the verified commit's hex hash (7-64 chars)`);
      }
      // SQ-468: the stored gitRef is resolved later in the board's checkout, not this worktree. A
      // worktree-relative name (HEAD, @, ORIG_HEAD, refs/worktree/*, a short name) means another
      // commit there, which left integrate and groomClose refusing tip_mismatch forever, so it
      // is replaced by the ticket ref, created at the submitted commit when missing.
      const requestedGitRef = String(args.gitRef || '').trim();
      const gitRef = requestedGitRef && !commitScope.worktreeRelativeGitRef(requestedGitRef)
        ? requestedGitRef
        : `refs/sidequest/${ticket.ref}`;
      const root = submissionRoot(meta, args.worktree, commit, gitRef);
      if (verifyEmbedsWorktreeRoot(args.verify, root)) {
        throw new Error(`submit: refused ${ticket.ref}; verify embeds this worktree path. Run verification from the repo root and use repo-relative paths.`);
      }
      // Range validation below resolves the ticket ref, so it is created before that; an existing
      // one is left where it is.
      const normalizedGitRef = requestedGitRef && requestedGitRef !== gitRef
        ? commitScope.boardSubmissionGitRef(root, ticket.ref, requestedGitRef, commit)
        : null;
      const verify = String(args.verify || '').trim();
      const collected = collectGitSubmissionFacts({ slug, ticket, root, commit, gitRef, base: args.base, by });
      const { target, range, scope } = collected;
      const unscopedPaths = ticket.dispatch?.sharedTree === true
        ? commitScope.unscopedWorkingPaths(root, scope)
        : [];
      const res = store.submitTicket(slug, args.ref, by, {
        commit,
        gitRef,
        range: range?.ok ? Object.assign({}, range, { integrationMode: target?.mode, integrationBranch: target?.branch }) : undefined,
        verify: args.verify,
        worktree: args.worktree,
        unscopedPaths,
        admissionFacts: collected.admissionFacts,
        force: args.force === true,
        submissionComment: { body, by, kind: 'comment', source: 'mcp' },
        source: 'mcp',
        sessionId: sessionOf(args),
      });
      if (res.ok) closeDispatchExecutor(ticket);
      const repinned = collected.repin?.moved
        ? (String(collected.repin.approval?.basis || 'waiver') === 'waiver'
          ? `The board repinned ${gitRef} from ${collected.repin.from} to the waived candidate ${collected.repin.to}.`
          : `The board repinned ${gitRef} from ${collected.repin.from} to the verified candidate ${collected.repin.to} on ${repinBasisText(collected.repin)}.`)
        : '';
      const normalized = normalizedGitRef && res?.ok
        ? `gitRef ${requestedGitRef} names a commit only inside this worktree, so the board stored ${gitRef} instead${normalizedGitRef.pinned ? `, pinned to ${commit}` : ''}. Omit gitRef next time; submit defaults to ${gitRef}.`
        : '';
      const advisory = [repinned, normalized].filter(Boolean).join(' ');
      return mutationAck(slug, advisory && res && typeof res === 'object'
        ? Object.assign({}, res, { advisory: [res.advisory, advisory].filter(Boolean).join(' ') })
        : res);
    },
  },
  {
    name: 'integrate',
    description: 'Deliver one ref or a comma-separated ref group. wave assembles and gates only as an options object at the current integration-target head; a refusal keeps submitted candidates parked. Review-rejected candidates stay parked for later supersession without blocking overlap checks; active and accepted pending candidates still block an incomplete participant set. Call again without wave to deliver. Terminal isolated worktrees are reclaimed best-effort after durable delivery. In local delivery (the default) it runs the pinned verifier twice, on the candidate and on the merged tree, and reports MCP progress as each gate starts and finishes, so a long integrate is not silence: read the phase name rather than probing the process table, and never retry a delivery that is still reporting phases, which would stack a second writer and a third concurrent suite behind the live one. Board deliveryChannel mode pr runs no local suite or publish lock: it pushes the wave branch, opens one auto-merge PR, and returns awaiting-merge (tickets stay doing; CI gates). Re-call without wave to reconcile: merged closes the tickets, pending stays awaiting-merge, red CI refuses wave_ci_failed.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'One ticket ref, or a comma-separated group for wave assembly and delivery.' },
        wave: { type: 'object', description: 'Wave assembly options: waveId, dependencies, verification, skipVerify, and verificationWaiver. Put group refs in ref, never in an array here.' },
        project: PROJECT_PROP,
        by: { type: 'string' },
        mode: { type: 'string', enum: ['merge', 'replay', 'apply'], description: 'Defaults to the board delivery setting.' },
        deliveryCommit: { type: 'string', description: 'Reachable delivered source commit or pinned working-tree candidate.' },
        deliveryInteractionCommit: { type: 'string', description: 'Reviewed descendant interaction, limited to submitted paths; the wave gate and merged-tree verifier still pass.' },
        deliveryMethod: { type: 'string', enum: ['reset', 'working-tree', 'manual'], description: 'For a non-reachable pinned candidate.' },
        reason: { type: 'string' },
        skipVerify: { type: 'boolean', description: 'Skip the pinned verifier only when verificationWaiver carries an authorized bounded waiver.' },
        verificationWaiver: VERIFICATION_WAIVER_PROP,
        session: { type: 'string' },
      },
      required: ['ref', 'by'],
    },
    async handler(args, context) {
      const { slug, meta } = resolveProject(args.project);
      const by = requireBy(args, 'integrate');
      const phaseReporter = integrationPhaseReporter(context);
      // Spread, so a client without a progressToken forwards no key at all.
      const phaseProgress = phaseReporter ? { onVerifyPhase: phaseReporter } : {};
      const refs = String(args.ref).split(',').map((ref: string) => ref.trim()).filter(Boolean);
      if (!refs.length) throw new Error('integrate: pass one or more ticket refs.');
      if (Object.hasOwn(args, 'wave')) {
        if (args.wave === null || Array.isArray(args.wave) || typeof args.wave !== 'object') {
          return mutationAck(slug, {
            ok: false,
            reason: 'wave_options_required',
            message: 'integrate: wave must be an options object. Pass every wave participant in the comma-separated ref string, for example ref: "SQ-1,SQ-2".',
          });
        }
        return waveAssemblyAck(slug, store.assembleSubmissionWave(slug, refs, Object.assign({}, args.wave, phaseProgress)));
      }
      const failures: Array<{ reason: string; message: string }> = [];
      const ticket = store.getTicket(slug, refs[0]!);
      if (refs.length > 1) {
        const groupUsesGit = store.submissionUsesGit(ticket);
        const groupPrDelivery = groupUsesGit && prDeliveryMode(slug);
        if (groupUsesGit && !groupPrDelivery) {
          const lock = await publish.publishLockStatus(meta.path);
          if (lock.locked && !publish.publishLockOwnedBySession(meta.path, sessionOf(args))) {
            return mutationAck(slug, combinedRefusal(ticket, [{
              reason: 'publish_lock_required',
              message: `integrate: publish lock is held by ${lock.holder?.by || lock.holder?.sessionId || 'another session'}; acquire or re-acquire it before delivery.`,
            }]));
          }
        }
        const target = groupUsesGit ? store.integrationTarget(slug) : undefined;
        const mode = args.mode == null ? store.boardConfig(slug).delivery : args.mode;
        const delivery = await store.integrateSubmissionWave(slug, refs, {
          mode,
          target,
          skipVerify: args.skipVerify === true,
          verificationWaiver: args.verificationWaiver,
          ...phaseProgress,
        });
        if (!delivery.ok) {
          return groupPrDelivery
            ? Object.assign(mutationAck(slug, delivery), prDeliveryRefusalFields(delivery))
            : mutationAck(slug, delivery);
        }
        if (delivery.state === 'awaiting-merge') return awaitingMergeAck(slug, delivery);
        const reason = delivery.state === 'merged'
          ? `Delivered assembled wave ${refs.join(', ')} via PR #${delivery.pr.number} (${delivery.pr.url}), merged as ${delivery.pr.mergeCommit}. Verify passed: ${delivery.integration.verify.evidence}`
          : `Delivered assembled wave ${refs.join(', ')} via ${delivery.integration.mode}.`;
        const ticketsBeforeClosure = refs.map((ref: string) => store.getTicket(slug, ref));
        const closures = refs.map((ref: string) => store.completeTicketAsControlPlane(slug, ref, { by, reason, purpose: 'integration' }));
        const failedClosure = closures.find((closure: any) => !closure.ok);
        for (const [index, closure] of closures.entries()) {
          if (!closure.ok) continue;
          closeDispatchExecutor(closure.ticket);
          await cleanupDeliveredWorktree(slug, meta.path, closure.ticket, Boolean(ticketsBeforeClosure[index]?.claim?.by));
        }
        return deliveredAck(slug, failedClosure || closures[0], delivery.integration, {
          verify: delivery.integration.verify,
          tickets: closures.map((closure: any) => closure.ticket || null),
        });
      }
      if (!ticket) {
        const delivery = await store.integrateSubmission(slug, args.ref, {
          mode: args.mode == null ? store.boardConfig(slug).delivery : args.mode,
          skipVerify: args.skipVerify === true,
          verificationWaiver: args.verificationWaiver,
          ...phaseProgress,
        });
        const failure: any = delivery.outside?.length ? { strayPaths: delivery.outside } : {};
        if (delivery.verify && /^verification_[a-z_]+_post_merge(?:_rollback_failed)?$/.test(String(delivery.reason))) failure.verifyFailed = delivery.verify;
        return Object.assign(mutationAck(slug, delivery), failure);
      }
      const usesGit = store.submissionUsesGit(ticket);
      const prDelivery = usesGit && prDeliveryMode(slug);
      if (usesGit && !prDelivery) {
        const lock = await publish.publishLockStatus(meta.path);
        if (lock.locked && !publish.publishLockOwnedBySession(meta.path, sessionOf(args))) {
          failures.push({
            reason: 'publish_lock_required',
            message: `integrate: publish lock is held by ${lock.holder?.by || lock.holder?.sessionId || 'another session'}; acquire or re-acquire it before delivery.`,
          });
        }
      }
      let target: any = null;
      if (usesGit) {
        try {
          target = store.integrationTarget(slug);
        } catch (error: any) {
          failures.push({
            reason: 'integration_target_unavailable',
            message: (error && error.message) || String(error),
          });
        }
      }
      const admitted = store.validateIntegrationSubmission(slug, args.ref, {
        deliveryInteractionCommit: args.deliveryInteractionCommit,
      });
      if (!admitted.ok) failures.push({
        reason: admitted.reason,
        message: admitted.message || `integrate: refused ${args.ref}; ${admitted.reason}.`,
      });
      if (failures.length) return mutationAck(slug, combinedRefusal(ticket, failures));
      if (args.deliveryCommit != null) {
        const recorded = store.recordDeliveredSubmission(slug, args.ref, {
          target,
          deliveryCommit: args.deliveryCommit,
          deliveryInteractionCommit: args.deliveryInteractionCommit,
          deliveryMethod: args.deliveryMethod,
          reason: args.reason,
          skipVerify: args.skipVerify === true,
          verificationWaiver: args.verificationWaiver,
          ...phaseProgress,
        });
        if (!recorded.ok) return mutationAck(slug, recorded);
        const deliveryTicket = recorded.ticket;
        const closed = store.completeTicketAsControlPlane(slug, args.ref, {
          by,
          reason: args.reason,
          purpose: 'integration',
        });
        if (closed.ok) {
          closeDispatchExecutor(recorded.ticket);
          await cleanupDeliveredWorktree(slug, meta.path, closed.ticket, Boolean(deliveryTicket?.claim?.by));
        }
        return deliveredAck(slug, closed, recorded.integration, {
          verify: recorded.integration.verify,
          ...(closed.ok ? { completion: closed.ticket.completion } : {}),
        });
      }
      const mode = args.mode == null ? store.boardConfig(slug).delivery : args.mode;
      const delivery = await store.integrateSubmission(slug, args.ref, {
        mode,
        target,
        skipVerify: args.skipVerify === true,
        verificationWaiver: args.verificationWaiver,
        ...phaseProgress,
      });
      if (!delivery.ok) {
        const failure: any = delivery.outside?.length ? { strayPaths: delivery.outside } : {};
        if (delivery.verify && /^verification_[a-z_]+_post_merge(?:_rollback_failed)?$/.test(String(delivery.reason))) failure.verifyFailed = delivery.verify;
        if (prDelivery) Object.assign(failure, prDeliveryRefusalFields(delivery));
        return Object.assign(mutationAck(slug, delivery), failure);
      }
      if (delivery.state === 'awaiting-merge') return awaitingMergeAck(slug, delivery);
      const integration = delivery.integration;
      const verification = store.verifyIntegration(slug, args.ref, {
        by,
        skipVerify: args.skipVerify === true,
        verificationWaiver: args.verificationWaiver,
        ...phaseProgress,
      });
      if (!verification.ok) {
        return Object.assign(mutationAck(slug, verification), { delivery: integration, verifyFailed: verification.verify });
      }
      const verifyReason = verification.verify.status === 'attestation'
        ? `Attestation accepted for ${verification.verify.artifact || 'the source revision'}.`
        : verification.verify.status === 'skipped'
          ? `Verification waived by ${verification.verify.waiver?.authority || 'an authorized human'}: ${verification.verify.waiver?.reason || verification.verify.evidence}.`
          : verification.verify.status === 'manual'
            ? `Manual verification recorded: ${verification.verify.evidence}.`
            : verification.verify.status === 'none'
              ? 'Verify: none.'
              : `Verify passed: ${verification.verify.command || verification.verify.evidence}.`;
      const reason = usesGit
        ? `Delivered via ${integration.mode} from ${integration.pinnedRef} (${integration.pinnedCommit}) onto ${integration.targetBranch}. ${verifyReason}`
        : `Delivered source revision ${integration.sourceRevision.source}:${integration.sourceRevision.value}. ${verifyReason}`;
      const deliveryTicket = delivery.ticket;
      const closed = store.completeTicketAsControlPlane(slug, args.ref, {
        by,
        reason,
        purpose: 'integration',
      });
      if (closed.ok) {
        closeDispatchExecutor(delivery.ticket);
        await cleanupDeliveredWorktree(slug, meta.path, closed.ticket, Boolean(deliveryTicket?.claim?.by));
      }
      return deliveredAck(slug, closed, integration, {
        verify: verification.verify,
        ...(closed.ok ? { completion: closed.ticket.completion } : {}),
      });
    },
  },
];

module.exports = { tools, missingReleaseFragment, missingReleaseFragmentMessage, submissionRangeFailureMessage, collectGitSubmissionFacts, rejectedRelatedReleaseFragments, foreignReleaseFragmentRefusal };
