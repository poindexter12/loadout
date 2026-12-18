'use strict';
/**
 * sidequest - storage layer
 *
 * One shared, dependency-free store used by the CLI, the capture hook, and the
 * dashboard server. Tickets live in a central home-directory store (not inside
 * each repo), keyed by the project's absolute path, so:
 *   - a repo never gets ticket JSON committed into it by accident, and
 *   - a single dashboard can show every project's board at once.
 *
 * Layout (root is SIDEQUEST_HOME, else $CLAUDE_CONFIG_DIR/sidequest, else ~/.claude/sidequest;
 * see resolveSidequestHome in claude-home.ts):
 *
 *   <root>/
 *     server.json                         # { port, pid, startedAt, url } of the live dashboard
 *     projects/
 *       <slug>/
 *         meta.json                       # { path, name, createdAt, seq }
 *         tickets/<id>.json               # one file per ticket
 *         assets/<id>/<file>              # images attached to a ticket
 *
 * <slug> is "<basename>-<8 hex of a hash of the absolute path>", so two
 * different folders that happen to share a basename never collide.
 *
 * Everything here is Node stdlib only and written to fail soft where a caller
 * (the hook) needs it to: a missing/corrupt file degrades to an empty result,
 * never a throw that could break a prompt.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { dispatchLaunchName, isReadOnlyExecutor, stableClaudeName, stableDispatchName, stableReadOnlyClaudeName, stableReadOnlyDispatchName, stablePinnedDispatchName, stableReadOnlyPinnedDispatchName, dispatchPinToken } = require('./exec-names.js');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const db = require('./db.js');
const sourceRevisionCapability = require('./source-revision-capability.js');
const {
  filesystemSnapshotCapability,
  filesystemSnapshotRevision,
  registerSourceRevisionCapability,
  sourceRevision,
  sourceRevisionAdapterFacts: resolveSourceRevisionAdapterFacts,
} = sourceRevisionCapability;
const { DEFAULT_CATEGORIES, ROUTING_PROFILE_SEED_REVISION, starterGatewayCapabilitiesFor, starterRoutingProfilesFor } = require('./category-defaults.js');
const commitScope = require('./commit-scope.js');
const { commitPaths } = commitScope;
const { preferredWorktreeIntegrationTarget, agentWorktreePath, agentWorktreeCandidates, resolvedAgentWorktree, reclaimUnclaimedDispatchWorktree } = require('./worktrees.js');
const { canonicalPath, checkoutInstanceIdentity, checkoutLayout, createWorktreeLease, worktreeResumeDecision, isCanonicalRegisteredWorktree } = require('./kernel/worktree.js');
const { reviewLockMessage } = require('./kernel/review-binding.js');
const { migrateIfNeeded } = require('./migrate.js');
const { catalogStateFingerprint, configuredExternalModelProvider, discoverExternalModels, gatewayProbesDeferred, providerReadiness } = require('./discovery.js');
const telemetry = require('./telemetry.js');
const { forcedClaimReleaseGuidance, negativeControlRecoveryGuidance, routingDisabledMessage } = require('./refusal-guidance.js');
const { canonicalPreparedDispatchExecutor, normalizePreparedDispatch } = require('./prepared-dispatch.js');
const { assertSidequestInstall, checkSidequestInstall, assertDispatchTransport, ensurePythonIoEncoding, localAheadOfUpstreamWarning } = require('./dispatch-preflight.js');
const { prepareAttempt, prepareDirectAttempt, transitionAttempt, attemptDiagnostic, VERIFICATION_KINDS } = require('./kernel/index.js');
const { landedRemoteFromTarget, proveLandedOnRemote } = require('./store/landed-authority.js');
const { createAssets } = require('./store/assets.js');
const { createNotifications } = require('./store/notifications.js');
const { createWorkers } = require('./store/workers.js');
const { createStories } = require('./store/stories.js');
const { createComments } = require('./store/comments.js');
const { createPlans } = require('./store/plans.js');
const { createReads } = require('./store/reads.js');
const {
  PARK_STATUS,
  createClaims,
  heldParkQuestions,
  openBlockingQuestions,
  parkCommentBody,
  parkQuestionStates,
  unparkCommentBody,
} = require('./store/claims.js');
const questionLog = require('./store/question-log.js');
const { createLocks } = require('./store/locks.js');
const { createPulse } = require('./store/pulse.js');
const { createRouting } = require('./store/routing.js');
const { createTickets } = require('./store/tickets.js');
const { createSubmissions } = require('./store/submissions.js');
const { createDispatch, preparedVerificationRequirement, pinnedVerifierNotice } = require('./store/dispatch.js');
const { createPaths } = require('./store/paths.js');
const { resolveSidequestHome } = require('./claude-home.js');
const { createCache } = require('./store/cache.js');
const { createConfig } = require('./store/config.js');
const { createSweeps } = require('./store/sweeps.js');
const { createServer } = require('./store/server.js');
const { createProjects } = require('./store/projects.js');
const { createWarnings } = require('./store/warnings.js');

let cacheLayer: any;
function sqliteDataVersion(...args: any[]) { return cacheLayer.sqliteDataVersion(...args); }
function newStoreCache(...args: any[]) { return cacheLayer.newStoreCache(...args); }
function residentCache(...args: any[]) { return cacheLayer.residentCache(...args); }
function invalidateStoreCaches(...args: any[]) { return cacheLayer.invalidateStoreCaches(...args); }
function putCachedRow(...args: any[]) { return cacheLayer.putCachedRow(...args); }
function deleteCachedRow(...args: any[]) { return cacheLayer.deleteCachedRow(...args); }
function cloneCached(...args: any[]) { return cacheLayer.cloneCached(...args); }
function ensureDir(...args: any[]) { return cacheLayer.ensureDir(...args); }

let configLayer: any;
function defaultProjectName(...args: any[]) { return configLayer.defaultProjectName(...args); }
function normalizeAlwaysInScope(...args: any[]) { return configLayer.normalizeAlwaysInScope(...args); }
function normalizeReadOnlyDeniedTools(...args: any[]) { return configLayer.normalizeReadOnlyDeniedTools(...args); }
function normalizeGeneratedPairPath(...args: any[]) { return configLayer.normalizeGeneratedPairPath(...args); }
function normalizeGeneratedPairs(...args: any[]) { return configLayer.normalizeGeneratedPairs(...args); }
function generatedPathFor(...args: any[]) { return configLayer.generatedPathFor(...args); }
function trackedGeneratedPaths(...args: any[]) { return configLayer.trackedGeneratedPaths(...args); }
function defaultAlwaysInScope(...args: any[]) { return configLayer.defaultAlwaysInScope(...args); }
function normalizeDeliveryMode(...args: any[]) { return configLayer.normalizeDeliveryMode(...args); }
function normalizeDeliveryChannel(...args: any[]) { return configLayer.normalizeDeliveryChannel(...args); }
function resolveDeliveryConfig(...args: any[]) { return configLayer.resolveDeliveryConfig(...args); }
function normalizeIntegrationMode(...args: any[]) { return configLayer.normalizeIntegrationMode(...args); }
function normalizeIntegrationBranch(...args: any[]) { return configLayer.normalizeIntegrationBranch(...args); }
function normalizeWorktreeIsolation(...args: any[]) { return configLayer.normalizeWorktreeIsolation(...args); }
function normalizeAutoApproveTestScope(...args: any[]) { return configLayer.normalizeAutoApproveTestScope(...args); }
function normalizeWorktreeSetup(...args: any[]) { return configLayer.normalizeWorktreeSetup(...args); }
function normalizeIntegrationVerifyTimeoutMs(...args: any[]) { return configLayer.normalizeIntegrationVerifyTimeoutMs(...args); }
function hasOriginRemote(...args: any[]) { return configLayer.hasOriginRemote(...args); }
function integrationBranchExists(...args: any[]) { return configLayer.integrationBranchExists(...args); }
function integrationTarget(...args: any[]) { return configLayer.integrationTarget(...args); }
function integrationTargetCommit(...args: any[]) { return configLayer.integrationTargetCommit(...args); }
function normalizeBoardName(...args: any[]) { return configLayer.normalizeBoardName(...args); }
function boardConfig(...args: any[]) { return configLayer.boardConfig(...args); }
function setBoardConfig(...args: any[]) { return configLayer.setBoardConfig(...args); }
function effectiveScope(...args: any[]) { return configLayer.effectiveScope(...args); }
// An empty binding means "nothing was bound", never "bind nothing". Accepting
// `[]` as an authoritative scope let a dispatch that captured no files override
// the ticket's real declared paths: the commit gate then saw an empty effective
// scope with a non-empty ticket.files, appended the release fragment, and
// demanded `.release/unreleased/<REF>.md` as the only path in scope. Three
// executors lost their runs to that in one hour, each editing a list the gate
// was not reading.
// A TERMINAL dispatch's binding is history, not authority. After a release the
// orchestrator can expand ticket.files or grant scope and finish the work under
// a direct claim, and syncLiveDispatchScope rightly never rewrites a dead
// dispatch — so an orchestrator submit was gated on the dead binding while
// pulse reported enforced: null for it, and a granted path had to land as an
// out-of-band commit (the-bot-resurrection SQ-825, three refused submits).
// A PENDING submission's admitted scope is different from that dead binding: it
// is evidence the board itself recorded. Sidequest grants paths at dispatch that
// never appear in ticket.files — the .release/unreleased/<REF>.md fragment every
// executor must author when it changes a published plugin, an auto-approved test
// scope — admits the candidate against them, and stores them on the submission.
// Because the attempt goes terminal at submit, and integration reads scope after
// that, the wave gate saw its own grant as an out-of-scope surface: every
// candidate carrying a release fragment invalidated with surface_overlap while
// its submission recorded unscopedPaths: [] (loadout SQ-37/44/46, one wave
// refusing all three participants). Honor it only while the submission is
// pending, so an integrated or superseded candidate stops widening scope.
function submittedScope(ticket?: any) {
  const submission = ticket?.submission;
  if (!submission || submission.integratedAt) return [];
  return Array.isArray(submission.admittedScope) ? submission.admittedScope : [];
}

function executionScope(slug?: any, ticket?: any) {
  const dispatch = ticket?.dispatch;
  const bound = dispatch && !dispatch.terminalAt ? dispatch.declaredFiles : null;
  if (Array.isArray(bound) && bound.length) {
    const granted = Array.isArray(ticket?.scopeResolution?.granted) ? ticket.scopeResolution.granted : [];
    return Array.from(new Set([...bound, ...effectiveScope(slug, { files: granted })]));
  }
  const submitted = submittedScope(ticket);
  if (submitted.length) return Array.from(new Set([...effectiveScope(slug, ticket), ...submitted]));
  return effectiveScope(slug, ticket);
}

let projectsLayer: any;
function ensureProject(...args: any[]) { return projectsLayer.ensureProject(...args); }
function readMeta(...args: any[]) { return projectsLayer.readMeta(...args); }
function metaLockPath(...args: any[]) { return projectsLayer.metaLockPath(...args); }
function withMetaLock(...args: any[]) { return projectsLayer.withMetaLock(...args); }
function nextSeq(...args: any[]) { return projectsLayer.nextSeq(...args); }
function nextStorySeq(...args: any[]) { return projectsLayer.nextStorySeq(...args); }
function setProjectNotify(...args: any[]) { return projectsLayer.setProjectNotify(...args); }
function setProjectRouting(...args: any[]) { return projectsLayer.setProjectRouting(...args); }
function projectRoutingEnabled(...args: any[]) { return projectsLayer.projectRoutingEnabled(...args); }
function archiveProject(...args: any[]) { return projectsLayer.archiveProject(...args); }
function unarchiveProject(...args: any[]) { return projectsLayer.unarchiveProject(...args); }
function deleteProjectExact(...args: any[]) { return projectsLayer.deleteProjectExact(...args); }
function listProjects(...args: any[]) { return projectsLayer.listProjects(...args); }
function findProject(...args: any[]) { return projectsLayer.findProject(...args); }
function mergeProject(...args: any[]) { return projectsLayer.mergeProject(...args); }

const FILESYSTEM_SNAPSHOT_ADAPTER = 'filesystem-snapshot';
const GIT_SOURCE_REVISION_ADAPTER = 'git';
const SOURCE_REVISION_SNAPSHOTS_MAX = 256;

function sourceRevisionAdapterForPath(projectPath: any) {
  let directory = path.resolve(projectPath);
  for (;;) {
    if (fs.existsSync(path.join(directory, '.git'))) return GIT_SOURCE_REVISION_ADAPTER;
    const parent = path.dirname(directory);
    if (parent === directory) return FILESYSTEM_SNAPSHOT_ADAPTER;
    directory = parent;
  }
}

function sourceRevisionSnapshots(meta: any) {
  return Array.isArray(meta?.sourceRevisionSnapshots)
    ? meta.sourceRevisionSnapshots.filter((snapshot: any) => snapshot?.source === FILESYSTEM_SNAPSHOT_ADAPTER && typeof snapshot.value === 'string')
    : [];
}

function persistFilesystemSnapshot(slug: any, revision: any) {
  return withMetaLock(slug, () => {
    const meta = readMeta(slug);
    if (!meta || meta.sourceRevisionAdapter !== FILESYSTEM_SNAPSHOT_ADAPTER) {
      throw new Error(`source revision adapter "${FILESYSTEM_SNAPSHOT_ADAPTER}" is not configured for project ${slug}.`);
    }
    const snapshots = sourceRevisionSnapshots(meta);
    if (!snapshots.some((snapshot: any) => snapshot.value === revision.value)) {
      snapshots.push(revision);
      meta.sourceRevisionSnapshots = snapshots.slice(-SOURCE_REVISION_SNAPSHOTS_MAX);
      putProject(slug, meta);
    }
    return revision;
  });
}

function filesystemSnapshotBaseline(slug: any, observedAt: string) {
  const meta = readMeta(slug);
  const revision = filesystemSnapshotRevision(String(meta?.path || ''), observedAt);
  if (!revision) {
    throw new Error(`project registration refused: the configured ${FILESYSTEM_SNAPSHOT_ADAPTER} adapter cannot snapshot ${String(meta?.path || slug)}.`);
  }
  return persistFilesystemSnapshot(slug, revision);
}

function dispatchBaselineForProject(slug: any, ticket: any, observedAt: string, baseCommit: any, nonRepoOutput: boolean) {
  const project = readMeta(slug);
  const revision = project?.sourceRevisionAdapter === FILESYSTEM_SNAPSHOT_ADAPTER
    ? filesystemSnapshotBaseline(slug, observedAt)
    : Object.freeze({
      source: nonRepoOutput ? 'project-snapshot' : 'git',
      value: String(baseCommit || ticket.id || ticket.ref),
      observedAt,
    });
  return Object.freeze({ revision, purpose: 'dispatch' as const });
}

function sourceRevisionAdapterFacts(slug: any, candidate: any, baseline: any) {
  const meta = readMeta(slug);
  if (meta?.sourceRevisionAdapter !== FILESYSTEM_SNAPSHOT_ADAPTER) {
    return resolveSourceRevisionAdapterFacts(slug, candidate, baseline);
  }
  const persistedCapability = filesystemSnapshotCapability(String(meta.path), (pinnedBaseline: any) => (
    sourceRevisionSnapshots(readMeta(slug)).some((snapshot: any) => (
      snapshot.source === pinnedBaseline.revision.source && snapshot.value === pinnedBaseline.revision.value
    ))
  ));
  const facts = resolveSourceRevisionAdapterFacts(slug, candidate, baseline, persistedCapability);
  if (facts?.baseline?.candidateExists) persistFilesystemSnapshot(slug, facts.candidate);
  return facts;
}

let warningsLayer: any;
let DISPATCH_DESCRIPTION_MIN: any;
function executorText(...args: any[]) { return warningsLayer.executorText(...args); }
function manualVerify(...args: any[]) { return warningsLayer.manualVerify(...args); }
const VERIFY_ORACLE_KINDS = VERIFICATION_KINDS;
function normalizeVerifyOracleKind(...args: any[]) { return warningsLayer.normalizeVerifyOracleKind(...args); }
function attestationErrors(...args: any[]) { return warningsLayer.attestationErrors(...args); }
function verifyOracleErrors(...args: any[]) { return warningsLayer.verifyOracleErrors(...args); }
function requireVerifyOracle(...args: any[]) { return warningsLayer.requireVerifyOracle(...args); }
function verifyCommandErrors(...args: any[]) { return warningsLayer.verifyCommandErrors(...args); }
function verifyCommandError(...args: any[]) { return warningsLayer.verifyCommandError(...args); }
function requireVerifyCommand(...args: any[]) {
  warningsLayer.requireVerifyCommand(...args);
  const command = String(args[0] || '').trim();
  const pluginDirectoryChanges = command.match(/(?:^|[;&]{1,2})\s*cd\s+plugins\/[^\s;&]+/g) || [];
  if (pluginDirectoryChanges.length > 1) {
    throw new Error('multi-plugin verify commands must use one subshell per plugin joined with &&, for example: (cd plugins/a && npm test) && (cd plugins/b && npm test)');
  }
}
function ticketReferenceWarnings(...args: any[]) { return warningsLayer.ticketReferenceWarnings(...args); }
function ticketPrescribesFix(...args: any[]) { return warningsLayer.ticketPrescribesFix(...args); }
function ticketCategoryWarnings(...args: any[]) { return warningsLayer.ticketCategoryWarnings(...args); }
function readonlyCategoryWriteIntentWarning(...args: any[]) { return warningsLayer.readonlyCategoryWriteIntentWarning(...args); }
function noDeclaredScopeWarning(...args: any[]) { return warningsLayer.noDeclaredScopeWarning(...args); }
function readonlyBrowserReviewWarning(...args: any[]) { return warningsLayer.readonlyBrowserReviewWarning(...args); }
function relativePathWithin(...args: any[]) { return warningsLayer.relativePathWithin(...args); }
function packageRootForScope(...args: any[]) { return warningsLayer.packageRootForScope(...args); }
function buildOutputDirectories(...args: any[]) { return warningsLayer.buildOutputDirectories(...args); }
function packageBuildOutputs(...args: any[]) { return warningsLayer.packageBuildOutputs(...args); }
function isTrackedBuildOutput(...args: any[]) { return warningsLayer.isTrackedBuildOutput(...args); }
function scopeIncludesPath(...args: any[]) { return warningsLayer.scopeIncludesPath(...args); }
function sourceBuildOutputWarnings(...args: any[]) { return warningsLayer.sourceBuildOutputWarnings(...args); }
function verifyCommandWarning(...args: any[]) { return warningsLayer.verifyCommandWarning(...args); }
function dispatchVerifyCommandError(...args: any[]) { return warningsLayer.dispatchVerifyCommandError(...args); }
function dispatchDescriptionError(...args: any[]) { return warningsLayer.dispatchDescriptionError(...args); }
function storyContractDriftWarnings(...args: any[]) { return warningsLayer.storyContractDriftWarnings(...args); }
function crossTicketStateWarnings(...args: any[]) { return warningsLayer.crossTicketStateWarnings(...args); }
function staleWorktreeCwdWarning(...args: any[]) { return warningsLayer.staleWorktreeCwdWarning(...args); }
function dispatchUncertaintyWarnings(...args: any[]) { return warningsLayer.dispatchUncertaintyWarnings(...args); }
function dispatchWarnings(ticket?: any, slug?: any) {
  const project = !slug && process.env.CLAUDE_PROJECT_DIR ? findProject(process.env.CLAUDE_PROJECT_DIR) : null;
  const board = slug || (project?.ok ? project.slug : null);
  const warnings = warningsLayer.dispatchWarnings(ticket, board);
  // SQ-348: unblocked ready work at a strictly higher priority, named first so the orchestrator
  // reads it before anything else in the result; warningPriority ranks it with the defect warnings.
  const priority = board && ticket?.ref ? priorityBypassNotice(ticket, readyTickets(board)) : null;
  // SQ-362: this is the only warnings array BOTH the MCP dispatch handler and the CLI present, so
  // it is where the pinned verify command becomes visible at dispatch time. Appended last and
  // worded without the phrase "verify command" so it ranks below the real defect warnings and is
  // the first thing dropped if a dispatch is already over the presented-warning budget.
  const pinned = pinnedVerifierNotice(ticket);
  return [...(priority ? [priority] : []), ...warnings, ...(pinned ? [pinned] : [])];
}
// SQ-348: the structured twin of the priority notice, for the dispatch result's higherPriorityReady
// field. It is not subject to the per-session warning dedupe, so a repeat dispatch still carries it.
function dispatchHigherPriorityReady(ticket?: any, slug?: any) {
  return slug && ticket?.ref ? dispatchPriorityBypass(ticket, readyTickets(slug)) : [];
}
function dispatchDeclaredFiles(...args: any[]) { return warningsLayer.dispatchDeclaredFiles(...args); }
function externalDeclaredFiles(...args: any[]) { return warningsLayer.externalDeclaredFiles(...args); }
function nonRepoExternalOutput(...args: any[]) { return warningsLayer.nonRepoExternalOutput(...args); }
function fencedBlocks(...args: any[]) { return warningsLayer.fencedBlocks(...args); }
function diffShapedBlock(...args: any[]) { return warningsLayer.diffShapedBlock(...args); }
function evidenceShapedBlock(...args: any[]) { return warningsLayer.evidenceShapedBlock(...args); }
function embedsCompleteEdit(...args: any[]) { return warningsLayer.embedsCompleteEdit(...args); }
function presolvedRoutingWarnings(...args: any[]) { return warningsLayer.presolvedRoutingWarnings(...args); }
function scopeConsumerWarningDetails(...args: any[]) { return warningsLayer.scopeConsumerWarningDetails(...args); }
function ticketPlanningWarnings(ticket?: any, projectPath?: any) {
  const project = projectPath ? findProject(projectPath) : null;
  return warningsLayer.ticketPlanningWarnings(ticket, projectPath, project?.ok ? project.slug : null);
}
function presentWarnings(...args: any[]) { return warningsLayer.presentWarnings(...args); }
function normalizeReadonlyOverride(...args: any[]) { return warningsLayer.normalizeReadonlyOverride(...args); }
function requestedReadonlyOverride(...args: any[]) { return warningsLayer.requestedReadonlyOverride(...args); }

let dispatch: any;
function dispatchState(...args: any[]) { return dispatch.dispatchState(...args); }
function activeDispatchRoute(...args: any[]) { return dispatch.activeDispatchRoute(...args); }
function refreshPreparedDispatches(...args: any[]) { return dispatch.refreshPreparedDispatches(...args); }

const {
  CLAUDE_RUNTIMES,
  CLAUDE_RUNTIME_LABELS,
  VALID_EFFORTS,
  BACKEND_SLUG_RE,
  BACKEND_KEY_RE,
  HAIKU_BACKEND_EFFORT,
  ROUTING_FALLBACK_DEFAULT,
  CLAUDE_QUOTA_FAILURES,
  coerceEffort,
  coerceComplexity,
  backendKey,
  discoveredByKey,
  discoveredBySlug,
  resolvedBackend,
  normalizeRouteModel,
  availableRoute,
  reportingModelForms,
  claudeRuntimeAlias,
  normalizeReportedModel,
  resolvedDispatchRoute,
  dispatchModelFor,
  dispatchRouteState,
  dispatchEffortCarrier,
  setDispatchEffortCarrier,
  configuredDispatchPins,
  execFromBackend,
  resolveExec,
  resolveReportedExec,
  resolveModelId,
  routingModels,
  getModelVocab,
  routeDescriptor,
  modelsPayload,
  classifyModelFilter,
  legacyCategoryForComplexity,
  normalizeRoute,
  claudeQuotaFailure,
  classifyDispatchFailure,
  terminalAgentFailure,
  getRoutingFallback,
  setRoutingFallback,
  routingProfileSettings,
  getRoutingProfile,
  routingProfileEntries,
  defaultRoutingProfileId,
  projectRoutingProfile,
  policyMutationProjects,
  mutateRoutingPolicy,
  projectCategoryRows,
  routingContext,
  resolvedProfileCategories,
  projectCategoryWarnings,
  getCategoryRoutePairs,
  getProjectCategories,
  getCategories,
  normalizeCategoryId,
  getCategory,
  normalizeArtifactRoots,
  requireArtifactRoots,
  normalizeCategory,
  routingProfileCategory,
  setRoutingProfileCategory,
  setCategory,
  removeRoutingProfileCategory,
  removeCategory,
  normalizeFullProjectCategory,
  setProjectCategory,
  detachCategory,
  setProjectRoutingProfile,
  setNewProjectRoutingProfile,
  listRoutingProfiles,
  normalizeRoutingProfileId,
  routingProfileDetails,
  createRoutingProfile,
  editRoutingProfile,
  retireRoutingProfile,
  canonicalRoutingValue,
  routingFingerprint,
  normalizedTaxonomy,
  canonicalLocalRows,
  localRowsFingerprint,
  routingProfileHygiene,
  hypotheticalTaxonomy,
  taxonomyDrift,
  repointRoutingProfiles,
  promoteRoutingProfile,
  removeProjectCategory,
  classifierCategories,
  routeProvider,
  routeReadyForAutomaticFallback,
  projectDispatchAdmission,
  resolveTicketRoute,
  resolveCategoryRoute,
  resolveCategoryFallback,
  providerDispatchRefusal,
  dispatchRouteRefusal,
  ticketCategory,
  execProjection,
  applyDerivedRouting,
} = createRouting({
  activeDispatchRoute,
  commitScope,
  configuredExternalModelProvider,
  crypto,
  database,
  db,
  discoverExternalModels,
  invalidateStoreCaches,
  listProjects,
  projectRoutingEnabled,
  providerReadiness,
  readGlobal,
  readMeta,
  refreshPreparedDispatches,
  residentCache,
  stableClaudeName,
  stableDispatchName,
  stableReadOnlyClaudeName,
  stableReadOnlyDispatchName,
  stablePinnedDispatchName,
  stableReadOnlyPinnedDispatchName,
  dispatchPinToken,
  transaction,
  cloneCached,
  dispatchState,
});




const AGENT_DESCRIPTION_MAX_LENGTH = 120;
const ARTIFACT_BASELINE_MAX_PATHS = 500;
const WORKTREE_SETUP_MAX_LENGTH = 1000;
const SHARED_TREE_ARTIFACT_MARKER = 'Shared-tree artifact mode: leave the generated map as working-tree output; verify, comment, and close with done. Do not commit, submit, push, or edit source.';
const CONTROL_PLANE_COMPLETION = Symbol('sidequest.control-plane-completion');
const DELIVERY_MODES = ['merge', 'replay', 'apply'];
const DEFAULT_INTEGRATION_VERIFY_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_INTEGRATION_VERIFY_TIMEOUT_MS = 60 * 60 * 1000;
const INTEGRATION_VERIFY_OUTPUT_TAIL_BYTES = 8 * 1024;
const EXECUTOR_ANCHORS_MAX = 4000;
const EXECUTOR_VERIFY_MAX = 1000;
const MANUAL_VERIFY_PREFIX = 'manual:';

const {
  dispatchTokenPrefix,
  executorClaimDispatchRefusal,
  sharedTreeRuntimeRefusal,
  sharedTreeArtifactRequested,
  categoryArtifactRoot,
  sharedTreeArtifactMode,
  dirtyPathKey,
  artifactPathIdentity,
  artifactWorkingState,
  captureArtifactBaseline,
  artifactScopeCheck,
  rederiveUnlaunchedPreparedRoute,
  stampDispatchEvent,
  pulseDispatchState,
  isolatedDispatchWorktreeMissing,
  isolatedDispatchWithMissingWorktree,
  terminalDispatchTarget,
  terminalDispatchForIdle,
  soleIdleCandidate,
  reviewCandidateTreeRefusal,
  setDispatchTerminal,
  appendReworkEvent,
  dispatchTokenDigest,
  dispatchTokenMatches,
  dispatchTokenForRequest,
  isSupersededDispatchToken,
  routingPolicyAffectsTicket,
  expiredPreparedDispatch,
  worktreeIsolationWarning,
  prepareDispatch,
  syncLiveDispatchVerification,
  dispatchPriorityBypass,
  priorityBypassNotice,
  storedDispatchRefusal,
  retirePreparedCompatibilityStaleAttempt,
  preparedCompatibilityHasProvenMismatch,
  supersedeUnboundAttempt,
  readDispatchBriefing,
  recoverLiveClaimDispatch,
  recordDispatchLaunch,
  recordDispatchAgentFailure,
  recoverDispatchQuotaFailure,
  bindDispatchWorktreeCreation,
  dispatchWorktreeCreationBoards,
  completeDispatchWorktreeCreation,
  recordDispatchWorktreeProvisioningFailure,
  recoverDispatchWorktreeCreation,
  rollbackDispatchWorktreeCreation,
  dispatchIdentityDiagnosis,
  dispatchIsolationExpectation,
  dispatchUnboundClaim,
  recordSanctionedCommit,
  dispatchWorkspace,
  dispatchDelta,
  postDispatchWorkingState,
  activeSharedTreeClaim,
  dispatchIdentityAmbiguous,
  dispatchCanBindRuntimeIdentity,
  recordDispatchRuntimeIdentity,
  claimWorktreeReconciliation,
  recordProvenLeaseOccupancy,
  recordClaimWorktreeRefusal,
  clearClaimWorktreeRefusal,
  claimWorktreeLeaseRefusal,
  bindDispatchClaimToken,
  bindDispatchAgent,
  dispatchMatchesStopIdentity,
  markDispatchStopped,
  reconcileLaunchedDispatches,
  ticketEvidenceDirectory,
  setDispatchPlanObserver,
} = (dispatch = createDispatch({
  ARTIFACT_BASELINE_MAX_PATHS,
  parkHeldOnTurnEnd: (...args: any[]) => parkHeldOnTurnEnd(...args),
  detachUnsentPark: (...args: any[]) => detachUnsentPark(...args),
  normalizeCategoryId: (...args: any[]) => normalizeCategoryId(...args),
  projectRoutingEnabled,
  routingDisabledMessage,
  getTicket,
  dispatchLaunchName,
  nextDispatchLaunchSeq,
  integrationTargetCommit,
  spawnDescription,
  claudeQuotaFailure: (...args: any[]) => claudeQuotaFailure(...args),
  canonicalPath,
  checkoutInstanceIdentity,
  checkoutLayout,
  createWorktreeLease,
  worktreeResumeDecision,
  isCanonicalRegisteredWorktree,
  classifyDispatchFailure: (...args: any[]) => classifyDispatchFailure(...args),
  terminalAgentFailure: (...args: any[]) => terminalAgentFailure(...args),
  SHARED_TREE_ARTIFACT_MARKER,
  assertDispatchTransport,
  assertSidequestInstall,
  checkSidequestInstall,
  prepareAttempt,
  transitionAttempt,
  attemptDiagnostic,
  ensurePythonIoEncoding,
  localAheadOfUpstreamWarning,
  availableRoute: (...args: any[]) => availableRoute(...args),
  boardConfig,
  claimIdleMs: () => claimIdleMs(),
  claimReclaimable: (...args: any[]) => claimReclaimable(...args),
  claimVerification: (...args: any[]) => claimVerification(...args),
  commitScope,
  crypto,
  database,
  db,
  dispatchReadOnly: (...args: any[]) => dispatchReadOnly(...args),
  dispatchBaselineForProject,
  dispatchVerifyCommandError: (...args: any[]) => dispatchVerifyCommandError(...args),
  dispatchRouteRefusal: (...args: any[]) => dispatchRouteRefusal(...args),
  dispatchRouteState: (...args: any[]) => dispatchRouteState(...args),
  effectiveScope: (...args: any[]) => effectiveScope(...args),
  execFileSync,
  execProjection: (...args: any[]) => execProjection(...args),
  fs,
  getCategory: (...args: any[]) => getCategory(...args),
  getStory: (...args: any[]) => getStory(...args),
  homeRoot: () => resolveSidequestHome(),
  integrationTarget,
  hasOriginRemote,
  pendingSubmission: pendingSubmissionForTickets,
  agentWorktreePath,
  agentWorktreeCandidates,
  resolvedAgentWorktree,
  reclaimUnclaimedDispatchWorktree,
  legacyCategoryForComplexity: (...args: any[]) => legacyCategoryForComplexity(...args),
  listProjects,
  listTickets,
  nonRepoExternalOutput,
  normalizeArtifactRoots: (...args: any[]) => normalizeArtifactRoots(...args),
  normalizeFiles: (...args: any[]) => normalizeFiles(...args),
  normalizeRoute: (...args: any[]) => normalizeRoute(...args),
  normalizeWorktreeIsolation,
  path,
  preparedDispatchTtlMs: (...args: any[]) => preparedDispatchTtlMs(...args),
  putTicket,
  readMeta,
  releaseTerminalClaim,
  resolveCategoryFallback: (...args: any[]) => resolveCategoryFallback(...args),
  resolveTicketRoute: (...args: any[]) => resolveTicketRoute(...args),
  resolveCategoryRoute: (...args: any[]) => resolveCategoryRoute(...args),
  resolveExec: (...args: any[]) => resolveExec(...args),
  stableExecutorName,
  staleWorktreeCwdWarning: (...args: any[]) => staleWorktreeCwdWarning(...args),
  storyExecutionContract: (...args: any[]) => storyExecutionContract(...args),
  ticketCategory: (...args: any[]) => ticketCategory(...args),
  ticketStorageRow,
  transaction: (...args: any[]) => transaction(...args),
  withTicketFileLock: (...args: any[]) => withTicketFileLock(...args),
  withTicketLock: (...args: any[]) => withTicketLock(...args),
  withTicketLocks: (...args: any[]) => withTicketLocks(...args),
}));

function descriptionField(...candidates: any[]) {
  for (const candidate of candidates) {
    const value = String(candidate == null ? '' : candidate).replace(/[\s\[\]]+/g, ' ').trim();
    if (value) return value;
  }
  return '';
}

// Claude Code replaces this description with live activity in the agent list, so
// dispatchLaunchName carries the durable route identity. Keep the route prefix here
// for launch notifications and stop lines, where this original description survives.
function spawnDescription(ticket?: any, resolved?: any) {
  const title = String(ticket && ticket.title || 'Sidequest ticket')
    .replace(/\[sidequest-route model=[a-z0-9][a-z0-9.-]{0,63} effort=(?:low|medium|high|xhigh|max)\]/gi, ' ')
    .replace(/\s+/g, ' ').trim() || 'Sidequest ticket';
  const model = descriptionField(resolved && resolved.runsLabel, resolved && resolved.runsModel, ticket && ticket.model) || 'unrouted';
  const effort = descriptionField(ticket && ticket.effort, resolved && resolved.effort) || 'unset';
  const prefix = `${model}, ${effort} · `;
  const maxTitleLength = Math.max(1, AGENT_DESCRIPTION_MAX_LENGTH - prefix.length);
  return `${prefix}${title.slice(0, maxTitleLength).trimEnd()}`.slice(0, AGENT_DESCRIPTION_MAX_LENGTH);
}

// The launch sequence is what keeps a redispatched name from shadowing a live
// sibling in the agent list, and it must move only when a real agent could
// already be wearing the current name. Re-preparing a dispatch that never
// launched keeps its name; a relaunch after a launched (resumed, reworked, or
// quota-recovered) attempt counts up.
function nextDispatchLaunchSeq(state?: any) {
  if (!state) return 1;
  const current = Number.isInteger(state.launchSeq) && state.launchSeq > 0 ? state.launchSeq : 1;
  return state.launchedAt ? current + 1 : current;
}

/* ------------------------------------------------------------------ *
 *  Roots and path helpers
 * ------------------------------------------------------------------ */

const { homeRoot, projectsRoot, serverFile, normalizeForHash, slugify, mainWorktreeRoot, nearestRepoRoot, projectDir, ticketsDir, assetsDir } = createPaths({ fs, os, path, crypto });

// The one answer to "which board does this session mean when a call names no
// project". The MCP server and the PreToolUse hooks both resolve through it, so
// a claim that omits `project` binds to the same board the claim handler uses.
function sessionProjectRoot() {
  return nearestRepoRoot(process.env.CLAUDE_PROJECT_DIR || process.cwd());
}

/* ------------------------------------------------------------------ *
 *  SQLite persistence
 * ------------------------------------------------------------------ */

const dbByHome = new Map<string, any>();
const transactionDepth = new WeakMap<object, number>();

// SQLite has no nested transactions, so anything that begins one has to know whether one is already open on
// that handle. Every writer must come through here rather than calling db.txn itself: the seed refreshers
// did, and since they run from database(), which code inside an open transaction is free to call, a stale
// seed turned into `cannot start a transaction within a transaction` from whichever unrelated test happened
// to leave a routing profile entry mismatched (SQ-2196).
function withinTransaction(handle: object, fn: () => any) {
  if (transactionDepth.get(handle)) return fn();
  transactionDepth.set(handle, 1);
  try {
    return db.txn(handle, fn);
  } finally {
    transactionDepth.delete(handle);
  }
}

cacheLayer = createCache({ database, db, fs });

const {
  acquireLock,
  busyWait,
  releaseLock,
  testClaimLockDelayMs,
  ticketLockPath,
  withTicketFileLock,
  withTicketLock,
  withTicketLocks,
} = createLocks({
  fs,
  path,
  ticketsDir,
  transaction,
  // Reads the open-transaction depth without opening the database: opening it runs seed repair,
  // which takes ticket locks of its own, so asking "is a transaction open" must never cause one.
  inTransaction: () => {
    const handle = dbByHome.get(homeRoot());
    return Boolean(handle && transactionDepth.get(handle));
  },
});

const { copyAsset, saveAssetData, assetPath } = createAssets({ assetsDir, ensureDir });

const {
  NOTIFICATION_KINDS,
  addNotification,
  cancelReminder,
  dismiss,
  fireDueReminders,
  getNotifyPrefs,
  getPendingReminder,
  listNotifications,
  markAllRead,
  markRead,
  pendingReminders,
  pruneRead,
  queueEventNotification,
  setNotifyPrefs,
  setReminder,
} = createNotifications({
  acquireLock,
  crypto,
  getTicket,
  path,
  projectsRoot,
  readGlobal,
  readMeta,
  releaseLock,
  transaction,
  writeGlobal,
});

function isTestSidePath(file?: any) {
  const normalized = String(file || '').replace(/\\/g, '/').toLowerCase();
  return /(^|\/)(?:test|tests|__tests__)(?:\/|$)/.test(normalized)
    || /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/.test(normalized);
}

// Release metadata is changelog prose the release tooling consumes and no test
// reads, so reverting it cannot make a changed test fail. SQ-494 was test-only,
// the release-fragment gate made it add .release/unreleased/SQ-494.md, and that
// fragment alone then counted as the non-test side and demanded a negative
// control nothing could run (SQ-496).
function isReleaseMetadataPath(file?: any) {
  const normalized = String(file || '').replace(/\\/g, '/');
  return /^\.release\/unreleased\/[^/]+\.md$/.test(normalized);
}

// The code a negative control reverts: neither a test nor release metadata.
function isNegativeControlSubjectPath(file?: any) {
  return !isTestSidePath(file) && !isReleaseMetadataPath(file);
}

// A clause ends at sentence punctuation followed by whitespace, a bracket, a
// dash, or a contrastive/causal connective. Commas and "or" do not end it, so
// a negation reaches every item of a negated list ("not TypeError,
// ImportError, or a collection error"), while "not X but a collection error"
// and "did not load because of a collection error" still report one (SQ-198).
const NEGATIVE_CONTROL_CLAUSE_BOUNDARY = /[.;:!?](?=\s|$)|[()[\]—–]|\s-\s|(?<![\w-])(?:but|however|although|though|whereas|because|since|due\s+to|caused\s+by|which|so|then)(?![\w-])/gi;
const NEGATIVE_CONTROL_NEGATION_CUE = /(?<![\w-])(?:none|no|not|never|without|neither|nor|rather\s+than|instead\s+of)(?![\w-])|n['’]?t(?![\w-])/i;

function negativeControlFailureKindNegated(text: string, matchIndex: number) {
  const preceding = text.slice(0, matchIndex);
  let clauseStart = 0;
  for (const boundary of preceding.matchAll(NEGATIVE_CONTROL_CLAUSE_BOUNDARY)) clauseStart = (boundary.index || 0) + boundary[0].length;
  return NEGATIVE_CONTROL_NEGATION_CUE.test(preceding.slice(clauseStart));
}

function negativeControlReportsFailureKind(text: string, pattern: RegExp) {
  // Every mention counts: a negated first mention must not hide a genuine one.
  for (const match of text.matchAll(pattern)) {
    if (!negativeControlFailureKindNegated(text, match.index || 0)) return true;
  }
  return false;
}

function negativeControlFailureKind(markerLine?: unknown) {
  // Classifies from the marker line's own reported evidence (the structured
  // target/assertion/command/failed=<n> report and any trailing context on
  // that same line), never from free-text prose elsewhere in the comment —
  // a narrative sentence discussing import/collection errors (including one
  // that negates them, e.g. "none is an import or collection error") must
  // not be mistaken for a reported failure kind.
  const text = String(markerLine || '');
  if (negativeControlReportsFailureKind(text, /\bimport\s*error\b/gi)) return 'import_error';
  if (negativeControlReportsFailureKind(text, /\bcollection\s+(?:error|failed|failure)\b/gi)) return 'collection_error';
  return '';
}

function unescapeJsStringLiteral(raw: string): string {
  return String(raw || '').replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (whole: string, esc: string) => {
    if (esc[0] === 'u') {
      const hex = esc[1] === '{' ? esc.slice(2, -1) : esc.slice(1);
      const code = parseInt(hex, 16);
      return Number.isNaN(code) ? whole : String.fromCodePoint(code);
    }
    if (esc[0] === 'x') {
      const code = parseInt(esc.slice(1), 16);
      return Number.isNaN(code) ? whole : String.fromCharCode(code);
    }
    const known: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' };
    if (esc.length === 1 && Object.prototype.hasOwnProperty.call(known, esc)) return known[esc] ?? esc;
    // Covers \' \" \` \\ and any other escaped char: the backslash is dropped,
    // the character itself is literal (matches what a JS engine, and every
    // test runner's printed name, actually produces).
    return esc;
  });
}

// Test definitions are recognized only in languages whose definition syntax
// these patterns describe. A shell suite has no such syntax: jq's
// `test("<regex>")` or a quoted fixture name inside a bash function body is
// data, and reading it as a JS `test(...)` call turned fixture strings into
// "required tests" no executor could ever satisfy (SQ-323).
const CALL_STYLE_TEST_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.cts', '.mts', '.tsx', '.dart']);
const PYTHON_TEST_EXTENSIONS = new Set(['.py']);
// `(?<![/)\]][a-z]*\.)` skips a method call on a regex literal or an
// expression result, e.g. `/^(a|b)$/.test('a')`, which is data, while still
// accepting a subtest call such as `t.test('name', ...)`.
const CALL_STYLE_TEST_DEFINITION = /(?<![/)\]][a-z]*\.)\b(?:test|it|specify)(?:\.(?:only|skip|todo))?\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/;
const PYTHON_TEST_DEFINITION = /\bdef\s+(test_[A-Za-z0-9_]+)/;

function testDefinitionName(line: string, extension: string) {
  if (CALL_STYLE_TEST_EXTENSIONS.has(extension)) {
    const match = line.match(CALL_STYLE_TEST_DEFINITION);
    return match ? unescapeJsStringLiteral(match[2] ?? '') : '';
  }
  if (PYTHON_TEST_EXTENSIONS.has(extension)) return line.match(PYTHON_TEST_DEFINITION)?.[1] || '';
  return '';
}

// Index of the `)` that closes the call whose `(` sits at `openIndex`, or -1
// when the source never balances it. Strings, template literals (with nested
// `${...}` code), comments and backslash escapes are skipped, so a paren in
// test data or a regex such as `/\(/` does not move the boundary.
function matchingCallParen(source: string, openIndex: number) {
  let depth = 0;
  let braceDepth = 0;
  let inTemplate = false;
  const interpolations: number[] = [];
  let index = openIndex;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (inTemplate) {
      if (char === '`') inTemplate = false;
      else if (char === '$' && next === '{') {
        interpolations.push(braceDepth);
        inTemplate = false;
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (char === '\'' || char === '"') {
      index += 1;
      while (index < source.length && source[index] !== char && source[index] !== '\n') index += source[index] === '\\' ? 2 : 1;
      index += 1;
      continue;
    }
    if (char === '`') {
      inTemplate = true;
    } else if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index);
      index = end === -1 ? source.length : end;
      continue;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    } else if (char === '{') {
      braceDepth += 1;
    } else if (char === '}') {
      if (interpolations.length && interpolations.at(-1) === braceDepth) {
        interpolations.pop();
        inTemplate = true;
      } else {
        braceDepth -= 1;
      }
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return -1;
}

// Each test definition with the 1-based line range of its own declaration:
// from the `test(`/`def test_` line to the line that closes it. A diff line is
// attributed to a test only when it falls inside this span (SQ-144), never to
// whichever definition merely precedes it.
function testDefinitionSpans(source: string, extension: string) {
  const lines = source.split(/\r?\n/);
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  const lineOfOffset = (target: number) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if ((lineStarts[mid] ?? 0) <= target) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
  const normalized = lines.join('\n');
  const spans: Array<{ start: number; end: number; name: string }> = [];
  lines.forEach((line: string, index: number) => {
    const name = testDefinitionName(line, extension);
    if (!name) return;
    const start = index + 1;
    let end = 0;
    if (CALL_STYLE_TEST_EXTENSIONS.has(extension)) {
      const match = line.match(CALL_STYLE_TEST_DEFINITION);
      const openIndex = (lineStarts[index] ?? 0) + (match?.index ?? 0) + (match?.[0].indexOf('(') ?? 0);
      const closeIndex = matchingCallParen(normalized, openIndex);
      if (closeIndex !== -1) end = lineOfOffset(closeIndex);
    } else {
      const indent = (line.match(/^\s*/)?.[0] ?? '').length;
      end = start;
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const body = lines[cursor] ?? '';
        if (!body.trim()) continue;
        if ((body.match(/^\s*/)?.[0] ?? '').length <= indent) break;
        end = cursor + 1;
      }
    }
    spans.push({ start, end, name });
  });
  // An unbalanced call (the scanner lost its place) ends where the next
  // definition starts, or at the end of the file.
  spans.forEach((span, index) => {
    if (span.end) return;
    const following = spans.slice(index + 1).find((entry) => entry.start > span.start);
    span.end = following ? following.start - 1 : lines.length;
  });
  return spans;
}

function innermostTestSpan(spans: Array<{ start: number; end: number; name: string }>, ...lines: number[]) {
  return spans
    .filter((span) => lines.every((line) => span.start <= line && line <= span.end))
    .reduce<{ start: number; end: number; name: string } | null>((best, span) => (!best || span.start > best.start ? span : best), null);
}

function changedTestNames(delta?: any, changedPaths?: any[]) {
  if (!delta?.workspace) return [];
  const names = new Set<string>();
  for (const file of changedPaths || []) {
    if (!isTestSidePath(file)) continue;
    const extension = path.extname(String(file)).toLowerCase();
    if (!CALL_STYLE_TEST_EXTENSIONS.has(extension) && !PYTHON_TEST_EXTENSIONS.has(extension)) continue;
    let source = '';
    let diff = '';
    try {
      source = fs.readFileSync(path.join(delta.workspace.root, file), 'utf8');
    } catch (_: any) {
      continue;
    }
    try {
      diff = execFileSync('git', ['diff', '--no-ext-diff', '--unified=0', delta.workspace.base, '--', file], {
        cwd: delta.workspace.root,
        encoding: 'utf8',
        windowsHide: true,
      });
    } catch (_: any) {
      continue;
    }
    const spans = testDefinitionSpans(source, extension);
    try {
      execFileSync('git', ['cat-file', '-e', `${delta.workspace.base}:${file}`], {
        cwd: delta.workspace.root,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (_: any) {
      for (const span of spans) names.add(span.name);
      continue;
    }
    // Only added and removed lines count, and only when they sit inside a
    // test's own declaration span. A helper, comment or blank line between two
    // tests belongs to neither, and the line after a hunk is never consulted,
    // so an untouched neighbouring test is not reported as modified (SQ-144).
    let newLine = 0;
    for (const line of diff.split(/\r?\n/)) {
      const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (hunk) {
        newLine = Number(hunk[1]);
        // A pure deletion leaves no added line to place. `+N,0` names the line
        // the removed block followed, so the deletion is inside a test only
        // when that line and the one after it share the test's span.
        if (hunk[2] === '0') {
          const span = innermostTestSpan(spans, newLine, newLine + 1);
          if (span) names.add(span.name);
        }
        continue;
      }
      if (line.startsWith('+') && !line.startsWith('+++')) {
        const addedName = testDefinitionName(line.slice(1), extension);
        if (addedName) names.add(addedName);
        const span = innermostTestSpan(spans, newLine);
        if (span) names.add(span.name);
        newLine += 1;
        continue;
      }
      if (line.startsWith(' ')) newLine += 1;
    }
  }
  return Array.from(names);
}

function normalizedNegativeControlTestName(name: unknown) {
  return String(name || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

// A test generated in a loop is named by a template literal, so its source
// name is `renders ${label} (${entry.capture})` while node --test prints each
// concrete expansion. The source name alone can never equal what an executor
// sees failing, so each `${...}` placeholder matches any runtime text and the
// literal parts must appear in order (SQ-497). Returns null for a name with no
// placeholder, which keeps the exact substring comparison.
function negativeControlTemplatePattern(normalizedName: string): RegExp | null {
  if (!normalizedName.includes('${')) return null;
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let source = '';
  let literal = '';
  let placeholders = 0;
  let index = 0;
  while (index < normalizedName.length) {
    if (normalizedName.startsWith('${', index)) {
      let depth = 1;
      let cursor = index + 2;
      while (cursor < normalizedName.length && depth > 0) {
        if (normalizedName[cursor] === '{') depth += 1;
        else if (normalizedName[cursor] === '}') depth -= 1;
        cursor += 1;
      }
      if (depth === 0) {
        source += `${escape(literal)}[\\s\\S]*?`;
        literal = '';
        placeholders += 1;
        index = cursor;
        continue;
      }
    }
    literal += normalizedName[index];
    index += 1;
  }
  if (!placeholders) return null;
  return new RegExp(source + escape(literal));
}

function negativeControlTestReport(comments: Array<{ body?: unknown }>, expectedTestNames: string[] = []) {
  const markerLines = comments.flatMap((comment) => String(comment?.body || '').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\[sidequest:negative-control-test\]\s+/i.test(line)));
  const reportedNames = markerLines
    .map((line) => line.match(/^\[sidequest:negative-control-test\]\s+(?:failed|unaffected)\s+(.+)$/i)?.[1] || '')
    .map(normalizedNegativeControlTestName)
    .filter(Boolean);
  const unreported = expectedTestNames.filter((expectedName) => {
    const normalizedExpectedName = normalizedNegativeControlTestName(expectedName);
    const template = negativeControlTemplatePattern(normalizedExpectedName);
    return !reportedNames.some((reportedName) => reportedName.includes(normalizedExpectedName)
      || normalizedExpectedName.includes(reportedName)
      || Boolean(template?.test(reportedName)));
  });
  return { markerLines, unreported };
}

// Names every field a [sidequest:negative-control] line gets wrong, so a
// refusal says which separator or field to fix instead of only that the line
// did not parse. The SQ-487 executor had to reverse-engineer the gate's regex
// to find a missing ';' before assertion= (SQ-497).
function negativeControlMarkerProblems(markerLine: string): string[] {
  const fields = markerLine.replace(/^\[sidequest:negative-control\]\s*/, '');
  const problems: string[] = [];
  const targetMatch = fields.match(/(?:^|\s)target=/);
  const assertionMatch = fields.match(/(?:^|[\s;])assertion=/);
  const assertionAt = assertionMatch ? (assertionMatch.index || 0) + assertionMatch[0].indexOf('assertion=') : -1;
  if (!targetMatch) problems.push('the target= field is missing; begin with target=<broken file:line or behavior>');
  else if (!fields.startsWith('target=')) problems.push('target= must come first, right after [sidequest:negative-control]');
  if (assertionAt === -1) {
    problems.push('the assertion= field is missing; add assertion=<named assertion> after the target field');
  } else if (targetMatch) {
    const beforeAssertion = fields.slice(0, assertionAt);
    if (!/;\s*$/.test(beforeAssertion)) problems.push('a ";" must separate the target field from assertion=');
    else if (!beforeAssertion.slice(beforeAssertion.indexOf('target=') + 'target='.length).replace(/;\s*$/, '').trim()) problems.push('the target= field is empty');
  }
  const counts = Array.from(fields.matchAll(/(?:^|\s)failed=(\S*)/g));
  const count = counts.at(-1);
  if (!count) {
    problems.push('the failed=<n> count is missing; end the fields with <command> failed=<n>');
  } else {
    if (!/^\d+/.test(count[1] || '')) problems.push(`failed= must be followed by a whole number, got "failed=${count[1] || ''}"`);
    if (assertionAt !== -1) {
      const assertionAndCommand = fields.slice(assertionAt + 'assertion='.length, count.index || 0);
      const lastSeparator = assertionAndCommand.lastIndexOf(';');
      if (lastSeparator === -1) {
        problems.push('a ";" must separate the assertion field from <command> failed=<n>');
      } else {
        if (!assertionAndCommand.slice(0, lastSeparator).trim()) problems.push('the assertion= field is empty');
        if (!assertionAndCommand.slice(lastSeparator + 1).trim()) problems.push('the <command> before failed=<n> is missing');
      }
    }
  }
  return problems;
}

function negativeControlProblemSentence(result?: any) {
  const problems: string[] = Array.isArray(result?.problems) ? result.problems : [];
  if (!problems.length) return '';
  return ` Found "${result.markerLine}": ${problems.join('; ')}.`;
}

function negativeControlResult(ticket?: any, expectedTestNames: string[] = []) {
  const claimHolder = String(ticket?.claim?.by || '').trim();
  if (!claimHolder) return { kind: 'missing' };
  const comments = Array.isArray(ticket.comments) ? ticket.comments : [];
  let otherControlAuthor = '';
  let malformedMarkerLine = '';
  for (const comment of comments.slice().reverse()) {
    const body = String(comment.body || '').trim();
    const markerLine = body.split(/\r?\n/).map((line: string) => line.trim()).find((line: string) => line.startsWith('[sidequest:negative-control]'));
    if (comment?.by !== claimHolder) {
      if (!otherControlAuthor && markerLine) otherControlAuthor = String(comment?.by || 'unknown');
      continue;
    }
    if (!markerLine) continue;
    // "waived <reason>" and "waived: <reason>" are the same statement. SQ-494's
    // "waived: ..." line fell through to malformed_marker because only
    // whitespace was accepted after the keyword (SQ-496).
    const waived = markerLine.match(/^\[sidequest:negative-control\]\s+waived(?:\s*:\s*|\s+)(.+)/);
    const waiverReason = waived?.[1]?.trim();
    if (waiverReason) return waiverReason.length >= 20 ? { kind: 'waived' } : { kind: 'short_waiver' };
    // Greedy `.+` for target/assertion backtracks to the LAST "; assertion="
    // and the LAST "; " before "<command> failed=<n>", which is the real
    // field boundary for the documented single-line format. A `[^;]+`
    // field cannot hold a ';' (e.g. a quoted test name like `parses "a;b"`),
    // which broke the whole-line match and surfaced as a false
    // missing_target_or_assertion refusal (SQ-213, hit by SQ-199/SQ-201).
    const failed = markerLine.match(/^\[sidequest:negative-control\]\s+target=(.+);\s*assertion=(.+);\s*(.+?)\s+failed=(\d+)/);
    if (failed) {
      if (!failed[1]?.trim() || !failed[2]?.trim()) return { kind: 'missing_target_or_assertion', markerLine, problems: negativeControlMarkerProblems(markerLine) };
      if (Number(failed[4]) === 0) return { kind: 'zero_failures' };
      const failureKind = negativeControlFailureKind(markerLine);
      if (failureKind) return { kind: failureKind };
      const testReport = negativeControlTestReport(comments.filter((comment: { by?: unknown, body?: unknown }) => comment.by === claimHolder), expectedTestNames);
      return testReport.unreported.length ? { kind: 'unreported_tests', tests: testReport.unreported, markerLines: testReport.markerLines } : { kind: 'failed' };
    }
    if (/^\[sidequest:negative-control\]\s+.+?\s+failed=\d+/.test(markerLine)) return { kind: 'missing_target_or_assertion', markerLine, problems: negativeControlMarkerProblems(markerLine) };
    if (!malformedMarkerLine) malformedMarkerLine = markerLine;
  }
  if (malformedMarkerLine) return { kind: 'malformed_marker', markerLine: malformedMarkerLine, problems: negativeControlMarkerProblems(malformedMarkerLine) };
  return otherControlAuthor ? { kind: 'wrong_author', by: otherControlAuthor } : { kind: 'missing' };
}

function negativeControlRefusal(ticket?: any, result?: any) {
  const recipe = negativeControlRecoveryGuidance();
  if (result.kind === 'import_error' || result.kind === 'collection_error') {
    const failure = result.kind === 'import_error' ? 'an ImportError' : 'a collection error';
    return {
      ok: false,
      reason: `negative_control_${result.kind}`,
      message: `${ticket.ref} completion refused: the recorded negative control failed with ${failure}. ${recipe}`,
    };
  }
  if (result.kind === 'missing_target_or_assertion') {
    return {
      ok: false,
      reason: 'negative_control_evidence_required',
      message: `${ticket.ref} completion refused: the negative control must name the broken target and the assertion that failed.${negativeControlProblemSentence(result)} ${recipe}`,
    };
  }
  if (result.kind === 'zero_failures') {
    return {
      ok: false,
      reason: 'negative_control_zero_failures',
      message: `${ticket.ref} completion refused: failed=0 means tests passed against the pre-change code and do not test the change. ${recipe}`,
    };
  }
  if (result.kind === 'unreported_tests') {
    return {
      ok: false,
      reason: 'negative_control_test_required',
      message: `${ticket.ref} completion refused: the negative control did not report these added or modified tests: ${result.tests.map((name: string) => JSON.stringify(name)).join(', ')}. Each quoted value is one exact test name; report it without the quotes.${result.tests.some((name: string) => negativeControlTemplatePattern(normalizedNegativeControlTestName(name))) ? ' A name with a ${...} placeholder is a template literal: report the runtime name the test runner printed, and any text fits each placeholder.' : ''} Claim-holder test markers found: ${(result.markerLines || []).map((line: string) => `"${line}"`).join(', ') || 'none'}. ${recipe}`,
    };
  }
  if (result.kind === 'short_waiver') {
    return {
      ok: false,
      reason: 'negative_control_waiver_too_short',
      message: `${ticket.ref} completion refused: a negative-control waiver needs a reason of at least 20 characters. ${recipe}`,
    };
  }
  if (result.kind === 'malformed_marker') {
    return {
      ok: false,
      reason: 'negative_control_required',
      message: `${ticket.ref} completion refused: found negative-control marker line "${result.markerLine}", but the number was not where it was expected${result.problems?.length ? `: ${result.problems.join('; ')}` : ''}. ${recipe}`,
    };
  }
  if (result.kind === 'wrong_author') {
    return {
      ok: false,
      reason: 'negative_control_required',
      message: `${ticket.ref} completion refused: a negative control was recorded by "${result.by}", but the current claim holder is "${ticket.claim.by}". ${recipe}`,
    };
  }
  return {
    ok: false,
    reason: 'negative_control_required',
    message: `${ticket.ref} completion refused: changed scoped paths include both test-side and non-test-side files (release fragments under .release/unreleased/ do not count as non-test), but the claim holder has not recorded a negative control. ${recipe}`,
  };
}

// Which changed paths inside this ticket's commit scope are demonstrably not its work?
// Two answers the board can already give, and they are the two the SQ-42 sweep needed:
// a path another live claim's execution scope covers, and a path whose dirty-baseline
// identity has not moved since this dispatch launched. Both only matter in a shared
// tree, and only for paths that entered scope through a directory or glob entry rather
// than being named outright: an exactly-declared path is what the ticket was dispatched
// to change, so a sibling's overlapping declaration must not strip it from the commit.
// Residual limitation: a human editing a file in the widened directory mid-run is
// invisible here, because the board records no per-executor write log (SQ-276).
function foreignCommitPaths(slug?: any, ticket?: any, root?: any) {
  const state = dispatchState(ticket);
  // An isolated worktree belongs to one executor: nothing in it is another ticket's
  // uncommitted work, and the shared-tree dirty baseline does not describe it.
  if (state && state.sharedTree === false) return { paths: [], owners: {} };
  const owners = new Map<string, Set<string>>();
  const note = (file: string, owner: string) => {
    if (!owners.has(file)) owners.set(file, new Set());
    owners.get(file)!.add(owner);
  };
  const projectPath = readMeta(slug)?.path || '';
  const treeKey = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const sameTree = !root || !projectPath || treeKey(projectPath) === treeKey(root);
  let changed: string[] = [];
  let inherited: string[] = [];
  try {
    if (sameTree) {
      const observed = postDispatchWorkingState(slug, state);
      changed = observed.working;
      inherited = observed.preExisting;
    } else {
      changed = commitScope.workingPaths(root);
    }
  } catch (_: any) {
    return { paths: [], owners: {} };
  }
  for (const file of inherited) note(file, 'pre-existing since dispatch base');
  const exact = new Set(executionScope(slug, ticket).map((scope: string) => commitScope.scopeKey(scope)));
  const widened = changed.filter((file) => !exact.has(commitScope.scopeKey(file)));
  if (widened.length) {
    let siblings: any[] = [];
    try {
      siblings = listActive(slug).filter((other: any) => other?.claim && other.ref !== ticket?.ref);
    } catch (_: any) {
      siblings = [];
    }
    for (const other of siblings) {
      const scope = executionScope(slug, other);
      if (!scope.length) continue;
      for (const file of widened) if (commitScope.isInScope(file, scope)) note(file, other.ref);
    }
  }
  return {
    paths: Array.from(owners.keys()).sort(),
    owners: Object.fromEntries(Array.from(owners.entries()).map(([file, refs]) => [file, Array.from(refs).sort()])),
  };
}

function foreignCommitPathsMessage(foreign?: any): string {
  const owners = foreign?.owners || {};
  return Object.keys(owners).sort().map((file) => `${file} (${(owners[file] || []).join(', ')})`).join('; ');
}

function completionScope(slug?: any, ticket?: any) {
  const relatedFragments = Array.isArray(ticket?.links)
    ? ticket.links.flatMap((link: any) => {
      if (link?.type !== 'related') return [];
      const source = getTicket(slug, link.ref);
      if (source?.submission?.review?.outcome !== 'rejected') return [];
      const fragment = commitScope.ticketReleaseFragment(source.ref);
      return fragment ? [fragment] : [];
    })
    : [];
  return [...new Set([...executionScope(slug, ticket), ...relatedFragments])];
}

function completionTreeCheck(slug?: any, ticket?: any, opts?: any) {
  const state = dispatchState(ticket);
  if (!state || state.readonly === true || state.nonRepoOutput === true) return { ok: true, applicable: false };
  const declaredFiles = completionScope(slug, ticket);
  if (!declaredFiles.length) return { ok: true, applicable: false };
  const delta = dispatchDelta(slug, ticket);
  if (!delta.ok) return { ok: true, applicable: false, unavailable: true };
  const changedPaths = Array.from(new Set([...delta.working, ...delta.committed]))
    .filter((file: string) => commitScope.isInScope(file, declaredFiles))
    .sort();
  if (!changedPaths.length && opts?.explicitNoOp !== true) {
    return {
      ok: false,
      reason: 'empty_declared_scope',
      declaredFiles,
      message: `${ticket.ref} completion refused: its declared write scope has an empty diff since dispatch base. Declared files: ${declaredFiles.join(', ')}. If this run intentionally made no repository change, report [sidequest:verify-complete] no-op: <evidence>; verification outcomes use [sidequest:verify-complete] <passed|failed_suite|toolchain_missing|could_not_run|timeout|manual|attestation|skipped|failed_check>: <evidence>.`,
    };
  }
  if (changedPaths.some(isTestSidePath) && changedPaths.some(isNegativeControlSubjectPath)) {
    const negativeControl = negativeControlResult(ticket, changedTestNames(delta, changedPaths));
    if (negativeControl.kind !== 'failed' && negativeControl.kind !== 'waived') return negativeControlRefusal(ticket, negativeControl);
  }
  return { ok: true, applicable: true, changedPaths, noOp: !changedPaths.length };
}

const {
  DEFAULT_CLAIM_ABANDON_MIN,
  DEFAULT_CLAIM_IDLE_MIN,
  DEFAULT_PREPARED_DISPATCH_TTL_HOURS,
  autoReleasedClaimMessage,
  claimAbandonMs,
  claimActivityMs,
  claimIdleAge,
  claimIdleMs,
  claimMaySubmit,
  claimReclaimable,
  claimReleaseBlocker,
  claimReleaseNote,
  claimReleaseVerdict,
  claimVerification,
  hasNoOpReleaseProof,
  preparedDispatchTtlMs,
  recordClaimVerification,
  releaseCommentBody,
  technicalBlockerRelease,
  verificationCompletionCheck,
  touchClaim,
  touchClaimActivity,
} = createClaims({
  completionTreeCheck,
  dispatchDelta,
  dispatchState,
  isolatedDispatchWorktreeMissing,
  getTicket,
  putTicket,
  withTicketLock,
  resumeHeldPark: (...args: any[]) => resumeHeldPark(...args),
});

const {
  addComment,
  createComment,
  isBlocked,
  linkTickets,
  openBlockers,
  openBlockersFromIndex,
  prepareComment,
  stripControlChars,
  stripLinksTo,
  unlinkTickets,
  upperRef,
} = createComments({
  crypto,
  getTicket,
  putTicket,
  queueEventNotification,
  recordClaimVerification,
  touchClaimActivity,
  verificationCompletionCheck,
  withTicketLock,
});

const {
  PLAN_ASSET_NAME,
  PLAN_BODY_MAX_BYTES,
  appendExperimentEntry,
  appendOverturnLine,
  applyExperimentVerdict,
  experimentPacket,
  ticketPlanInfo,
  writeOracleExperimentRound,
  writeTicketPlan,
} = createPlans({
  assetPath,
  assetsDir,
  clearOracleMarker,
  createComment,
  fs,
  getTicket,
  isReadOnlyExecutor,
  nullableText,
  path,
  putTicket,
  queueEventNotification,
  stripControlChars,
  withTicketLock,
});

function ticketStoryId(...args: any[]) {
  return coerceStoryId(...args);
}

const {
  DECLARED_FILES_MAX,
  CONTRACT_NAMES_MAX,
  LABELS_MAX,
  categoryReadOnly,
  readOnlyOverrideActive,
  dispatchReadOnly,
  submissionReviewRelation,
  createTicket,
  normalizeLabels,
  normalizeFiles,
  scopeExpansionFiles,
  scopeExpansionCommand,
  requestScope,
  migrateLegacyScopeRequest,
  overlappingScopePaths,
  scopesOverlap,
  normalizeContracts,
  contractCollisionReasons,
  contractMetadata,
  readyWaves,
  readyWaveDependencies,
  normalizeAssignee,
  updateTicket,
  deleteTicket,
  archiveTicket,
  unarchiveTicket,
  archiveAllDone,
  listArchived,
  listActive,
} = createTickets({
  EXECUTOR_ANCHORS_MAX,
  EXECUTOR_VERIFY_MAX,
  acquireLock,
  assetPath,
  assetsDir,
  boardConfig,
  claimReclaimable,
  coerceComplexity,
  coercePriority,
  commitScope,
  copyAsset,
  createComment,
  database,
  deleteCachedRow,
  dispatchState,
  dispatchVerifyCommandError,
  syncLiveDispatchVerification,
  effectiveScope,
  execFileSync,
  executorText,
  fs,
  getCategory,
  getStory: (...args: any[]) => getStory(...args),
  getTicket,
  listTickets,
  makeWorkedBy,
  newTicketId,
  nextSeq,
  normalizeRoute,
  path,
  pendingSubmission: pendingSubmissionForTickets,
  putTicket,
  queryTickets,
  queueEventNotification,
  readMeta,
  readyTickets,
  releaseLock,
  requestedReadonlyOverride,
  requireStatus,
  requireVerifyOracle,
  transaction: (...args: any[]) => transaction(...args),
  normalizeVerifyOracleKind,
  saveAssetData,
  ticketLockPath,
  ticketStoryId,
  touchClaimActivity,
  upperRef,
  stripLinksTo,
  withTicketLock,
});

function pendingSubmissionForTickets(...args: any[]) {
  return pendingSubmission(...args);
}

function checkpointProjectionForRead(...args: any[]) {
  return checkpointProjection(...args);
}

function oracleProjectionForRead(...args: any[]) {
  return oracleProjection(...args);
}

function submissionReadinessForRead(...args: any[]) {
  return submissionReadiness(...args);
}

const {
  briefTicket,
  listPayload,
  readyPayload,
} = createReads({
  checkpointProjection: checkpointProjectionForRead,
  claimIdleMs,
  claimReclaimable,
  classifierCategories,
  contractMetadata,
  countTickets,
  database,
  db,
  openBlockers,
  openBlockersFromIndex,
  oracleProjection: oracleProjectionForRead,
  pendingSubmission: pendingSubmissionForTickets,
  queryTickets,
  readyNotDispatchable,
  readyTickets,
  readyWaveDependencies,
  readyWaves,
  routeDescriptor,
  submissionReadiness: submissionReadinessForRead,
});

const {
  markLongRunFlagged,
  reconcileSession,
  registerWorker,
  sessionClaims,
  unregisterClaim,
} = createWorkers({
  acquireLock,
  addComment,
  dispatchState,
  getTicket,
  path,
  projectsRoot,
  readGlobal,
  releaseLock,
  releaseTicket,
  transaction,
  writeGlobal,
});

const {
  DEFAULT_CHECKPOINT_TTL_MIN,
  MAX_CHECKPOINT_TTL_MIN,
  REJECTION_REVIEW_MAX,
  REJECTION_REASON_MAX,
  checkpointTtlMs,
  checkpointProjection,
  oracleProjection,
  checkpointTicket,
  submissionReadiness,
  submissionProjection,
  pendingSubmission,
  submissionUsesGit,
  workingTreeVerification,
  verifyIntegration,
  validateIntegrationSubmission,
  recordDeliveredSubmission,
  recordAbandonedSubmission,
  integrateSubmission,
  integrateSubmissionWave,
  closeSubmissionAsSuperseded,
  submissionOwnershipFailure,
  submitTicket,
  recordVerificationCapture,
  recordSubmissionRejection,
  reconcileSubmissionRejections,
  reworkSubmission,
  clearSubmission,
  assembleSubmissionWave,
  recordSubmissionWaveDelivery,
  markWaveAwaitingMerge,
  findAwaitingMergeWaves,
  readWavePr,
  setGitHubPrPort,
  submissionsPayload,
} = createSubmissions({
  EXECUTOR_VERIFY_MAX,
  INTEGRATION_VERIFY_OUTPUT_TAIL_BYTES,
  MANUAL_VERIFY_PREFIX,
  acquireLock,
  addComment,
  appendReworkEvent,
  artifactWorkingState,
  autoReleasedClaimMessage,
  boardConfig,
  boundedExcerptForSubmission: (...args: any[]) => boundedExcerpt(...args),
  claimReclaimable,
  commitScope,
  completionTreeCheck,
  coerceStatus,
  createComment,
  crypto,
  dirtyPathKey,
  dispatchState,
  executionScope,
  ensureDir,
  execFileSync,
  fs,
  getTicket,
  integrationTarget,
  integrationTargetCommit,
  listTickets,
  manualVerify,
  VERIFY_ORACLE_KINDS,
  normalizeVerifyOracleKind,
  attestationErrors,
  verifyOracleErrors,
  requireVerifyOracle,
  normalizeDeliveryMode,
  normalizeIntegrationBranch,
  normalizeIntegrationVerifyTimeoutMs,
  nullableText,
  path,
  prepareComment,
  projectDir,
  putTicket,
  queueEventNotification,
  readMeta,
  recordedReviewPass,
  recordLifecycleAttempt,
  releaseLock,
  resolveDeliveryConfig,
  setDispatchTerminal,
  spawnSync,
  stampDispatchEvent,
  ticketLockPath,
  transaction,
  transitionAttempt,
  attemptDiagnostic,
  unregisterClaim,
  verifyCommandErrors,
  verifyCommandError,
  withTicketLock,
});

let refreshingRoutingProfileSeeds = false;
const routingProfileSeedStates = new Map<string, string>();

// SQ-485: the catalog-state seed refresh below is the only thing on the open path that reaches model-gateway, and
// in a fresh process it always runs: discovery spawns `model-gateway catalog --refresh` for a stale catalog and a
// `node -e fetch` probe of ANTHROPIC_BASE_URL, two synchronous children (~90-160 ms each, ~15 s each under an
// Endpoint Security stall, SQ-478). Every hook is a fresh process that only reads the board, so it paid both on
// every event. A process that declared gateway probes deferred (discovery.ts DEFER_GATEWAY_PROBES_KEY, set by
// hooks/shared/sqlite-budget.ts for every hook) skips this refresh; the MCP server and the CLI still refresh on
// open and whenever the catalog fingerprint moves, so the persisted seed routes a hook reads stay current.

// Gateway slugs the seed profiles' own stored rows already pin. See starterGatewayCapabilitiesFor
// (category-defaults.ts) for why they count as installed whatever live readiness says right now: without
// them a readiness dip rewrites every Codex seed route to its default Claude route, and a dispatch in that
// window runs Sonnet as the configured route, with nothing anywhere saying a substitution happened (SQ-321).
function pinnedSeedGatewayModelSlugs(handle?: any): string[] {
  const slugs: string[] = [];
  // Through lib/db's read helpers like the rest of the open path, so a hook's lock budget governs them.
  for (const row of db.selectRows(handle, `
    SELECT entries.data AS data
    FROM routing_profile_entries entries
    JOIN routing_profiles profiles ON profiles.id = entries.profile_id
    WHERE profiles.source = 'seed' AND profiles.seed_revision IS NOT NULL
  `)) {
    let category: any;
    try { category = JSON.parse((row as any).data); } catch (_: any) { continue; }
    if (!category || typeof category !== 'object') continue;
    for (const key of ['route', 'fallback']) {
      const model = category[key] && category[key].model;
      if (typeof model === 'string' && model.trim()) slugs.push(model.trim().toLowerCase());
    }
  }
  return slugs;
}

function installedProviderSeedProfiles(handle?: any) {
  const capabilities = new Map<string, any>();
  for (const model of discoverExternalModels()) {
    if (providerReadiness(model.provider)?.ready !== true) continue;
    capabilities.set(model.slug, model);
  }
  for (const model of starterGatewayCapabilitiesFor(pinnedSeedGatewayModelSlugs(handle))) {
    if (!capabilities.has(model.slug)) capabilities.set(model.slug, model);
  }
  return starterRoutingProfilesFor([...capabilities.values()]);
}

function refreshRoutingProfileSeeds(handle?: any) {
  const pending: any[] = [];
  for (const seed of installedProviderSeedProfiles(handle)) {
    // Through lib/db's read helpers, like every read on the open path, so a hook's lock budget governs them.
    const profile: any = db.selectRow(handle, `
      SELECT id, seed_revision FROM routing_profiles WHERE source = 'seed' AND seed_key = ?
    `, [seed.id]);
    if (!profile || profile.seed_revision == null) continue;
    const existing: any[] = db.selectRows(handle, `
      SELECT category_id, data, position FROM routing_profile_entries
      WHERE profile_id = ? ORDER BY position, category_id
    `, [profile.id]);
    const matchesSeed = existing.length === seed.categories.length
      && existing.every((entry: any, position: number) => entry.category_id === seed.categories[position].id
        && entry.data === JSON.stringify(seed.categories[position])
        && Number(entry.position) === position);
    if (Number(profile.seed_revision) >= ROUTING_PROFILE_SEED_REVISION && matchesSeed) continue;
    pending.push({ seed, profileId: profile.id });
  }
  if (!pending.length) return;
  withinTransaction(handle, () => {
    const now = new Date().toISOString();
    const affected = new Set<string>();
    for (const { seed, profileId } of pending) {
      handle.prepare('DELETE FROM routing_profile_entries WHERE profile_id = ?').run(profileId);
      seed.categories.forEach((category: any, position: number) => {
        handle.prepare(`
          INSERT INTO routing_profile_entries (profile_id, category_id, data, position, updated_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(profileId, category.id, JSON.stringify(category), position, now);
      });
      handle.prepare(`
        UPDATE routing_profiles SET name = ?, description = ?, seed_revision = ?, revision = revision + 1, updated_at = ?
        WHERE id = ?
      `).run(seed.name, seed.description, ROUTING_PROFILE_SEED_REVISION, now, profileId);
      for (const row of handle.prepare('SELECT project FROM project_routing_profiles WHERE profile_id = ?').all(profileId)) {
        affected.add(String(row.project));
      }
    }
    refreshPreparedDispatches(handle, [...affected], null, { preservePrepared: true });
  });
  invalidateStoreCaches();
}

// A stored read-only category that predates the readonly flag, parsed for rewriting; null when the row needs nothing.
function unflaggedReadonlyCategory(data: unknown, readonlyIds: ReadonlySet<string>, id?: unknown): any {
  let category: any;
  try { category = JSON.parse(data as string); } catch (_: any) { return null; }
  if (!category || typeof category !== 'object' || Array.isArray(category)) return null;
  if (!readonlyIds.has(String(id === undefined ? category.id : id)) || category.readonly !== undefined) return null;
  return category;
}

function readonlyCategorySeedsPending(handle: any, readonlyIds: ReadonlySet<string>): boolean {
  return db.selectRows(handle, 'SELECT data FROM routing_profile_entries')
    .some((row: any) => unflaggedReadonlyCategory(row.data, readonlyIds))
    || db.selectRows(handle, 'SELECT id, data FROM project_categories')
      .some((row: any) => unflaggedReadonlyCategory(row.data, readonlyIds, row.id));
}

function refreshReadonlyCategorySeeds(handle?: any): boolean {
  const readonlyIds = new Set([
    ...DEFAULT_CATEGORIES.filter((category: any) => category.readonly === true).map((category: any) => category.id),
    'hand-analysis',
  ]);
  // This runs on every store open, which means every hook process. BEGIN IMMEDIATE takes the machine-global
  // write lock even when nothing changes, so look first with plain reads and only transact when a row is
  // actually stale (SQ-125). The transaction re-reads, so a writer that lands in between is still honoured.
  // A writer that commits after this look is caught by the data_version recheck in database() (SQ-133).
  if (!readonlyCategorySeedsPending(handle, readonlyIds)) return false;
  const affected = new Set<string>();
  let changed = false;
  withinTransaction(handle, () => {
    const updateProfileEntry = handle.prepare('UPDATE routing_profile_entries SET data = ?, updated_at = ? WHERE profile_id = ? AND category_id = ?');
    const updateProjectEntry = handle.prepare('UPDATE project_categories SET data = ? WHERE project = ? AND id = ?');
    const now = new Date().toISOString();
    for (const row of handle.prepare('SELECT profile_id, category_id, data FROM routing_profile_entries').all()) {
      const category = unflaggedReadonlyCategory(row.data, readonlyIds);
      if (!category) continue;
      category.readonly = true;
      updateProfileEntry.run(JSON.stringify(category), now, row.profile_id, row.category_id);
      for (const project of handle.prepare('SELECT project FROM project_routing_profiles WHERE profile_id = ?').all(row.profile_id)) affected.add(String(project.project));
      changed = true;
    }
    for (const row of handle.prepare('SELECT project, id, data FROM project_categories').all()) {
      const category = unflaggedReadonlyCategory(row.data, readonlyIds, row.id);
      if (!category) continue;
      category.readonly = true;
      updateProjectEntry.run(JSON.stringify(category), row.project, row.id);
      affected.add(String(row.project));
      changed = true;
    }
    if (changed) refreshPreparedDispatches(handle, [...affected], [...readonlyIds]);
  });
  return changed;
}

// The seed check above is a look-then-write, and a long-lived server keeps its handle for its whole life, so a
// check made once at open would leave a row that another writer stores unflagged later (an older plugin version,
// or one committing between the look and the return) stale for good. PRAGMA data_version changes exactly when
// another connection commits, and reading it takes no write lock, so the check reruns whenever it moves.
const readonlySeedCheckedVersions = new WeakMap<object, number>();
let refreshingReadonlySeeds = false;

function refreshReadonlyCategorySeedsForDataVersion(handle: any): void {
  // Never from inside a transaction (nor from the refresh's own nested store calls): a seed fix must commit on
  // its own, not ride along with, and roll back with, an unrelated caller's write.
  if (refreshingReadonlySeeds || transactionDepth.get(handle)) return;
  const version = Number(db.selectRow(handle, 'PRAGMA data_version')?.data_version) || 0;
  if (readonlySeedCheckedVersions.get(handle) === version) return;
  refreshingReadonlySeeds = true;
  try {
    const changed = refreshReadonlyCategorySeeds(handle);
    // Record the version read BEFORE the check: a commit that lands after it moves the version and forces one
    // more pass. This connection's own seed commit leaves the version alone, so the fix cannot loop, and for
    // the same reason a resident cache built before it would never notice the change without an invalidation.
    readonlySeedCheckedVersions.set(handle, version);
    if (changed) invalidateStoreCaches();
  } finally {
    refreshingReadonlySeeds = false;
  }
}

function refreshRoutingProfileSeedsForCatalogState(handle: unknown, root: string) {
  const currentState = catalogStateFingerprint();
  if (routingProfileSeedStates.get(root) === currentState) return;
  refreshRoutingProfileSeeds(handle);
  routingProfileSeedStates.set(root, catalogStateFingerprint());
}

function database() {
  const root = homeRoot();
  let handle = dbByHome.get(root);
  if (!handle) {
    handle = db.openDb(root);
    migrateIfNeeded(handle, root);
    dbByHome.set(root, handle);
  }
  refreshReadonlyCategorySeedsForDataVersion(handle);
  if (!refreshingRoutingProfileSeeds && !gatewayProbesDeferred()) {
    refreshingRoutingProfileSeeds = true;
    try {
      refreshRoutingProfileSeedsForCatalogState(handle, root);
    } finally {
      refreshingRoutingProfileSeeds = false;
    }
  }
  return handle;
}

function transaction(fn?: any) {
  return withinTransaction(database(), fn);
}

function putProject(slug?: any, meta?: any) {
  putCachedRow(database(), 'projects', { slug, data: meta });
}

function ticketStorageRow(slug?: any, ticket?: any) {
  const stored = Object.assign({}, ticket);
  if (stored.category && typeof stored.category === 'object') stored.category = stored.categoryId || stored.category.id;
  delete stored.categoryId;
  delete stored.warnings;
  delete stored.exec;
  delete stored.model;
  delete stored.effort;
  return {
    id: stored.id,
    project: slug,
    ref: stored.ref || null,
    status: stored.status || null,
    archived: stored.archived ? 1 : 0,
    ord: Number(stored.order) || 0,
    claim_by: stored.claim && stored.claim.by ? stored.claim.by : null,
    data: stored,
  };
}

function putTicket(slug?: any, ticket?: any) {
  putCachedRow(database(), 'tickets', ticketStorageRow(slug, ticket));
  const project = readMeta(slug);
  telemetry.emitTicket({ slug, path: project && project.path }, applyDerivedRouting(Object.assign({}, ticket), { project: slug }));
}

function putStory(slug?: any, story?: any) {
  putCachedRow(database(), 'stories', { id: story.id, project: slug, data: story });
}

function readGlobal(key?: any, fallback?: any) {
  const value = db.getRow(database(), 'globals', key);
  return value == null ? fallback : value;
}

function writeGlobal(key?: any, value?: any) {
  putCachedRow(database(), 'globals', { key, data: value });
}

/* ------------------------------------------------------------------ *
 *  Ids
 * ------------------------------------------------------------------ */

function newTicketId() {
  const t = Date.now().toString(36);
  const r = crypto.randomBytes(4).toString('hex');
  return `tk_${t}_${r}`;
}

/* ------------------------------------------------------------------ *
 *  Projects
 * ------------------------------------------------------------------ */

// `awaiting-user` is the parked status (US-8): a ticket waiting on a user answer to a question
// its executor asked. It is entered only by release({kind:"question"}) or a held executor's turn
// end, never by add or update, and it is never ready or dispatchable.
const VALID_STATUS = ['todo', 'doing', 'awaiting-user', 'awaiting-oracle', 'done'];
const VALID_PRIORITY = ['low', 'normal', 'high', 'urgent'];

const STORY_PALETTE = ['#c2683f', '#3f8f8a', '#7a5ba8', '#7d8a3f', '#b45573', '#4a72a8', '#c19a3e', '#4f8f6a'];
const STORY_COLOR_NAMES: Record<string, string> = {
  terracotta: '#c2683f', teal: '#3f8f8a', violet: '#7a5ba8', olive: '#7d8a3f',
  rose: '#b45573', steel: '#4a72a8', amber: '#c19a3e', green: '#4f8f6a',
};

// Normalize a requested story colour to a #rrggbb string, or null if it isn't a
// hex (#rgb / #rrggbb) or a known name — callers fall back to autoStoryColor().
function parseStoryColor(input?: any) {
  if (input == null) return null;
  const s = String(input).trim().toLowerCase();
  if (!s) return null;
  if (STORY_COLOR_NAMES[s]) return STORY_COLOR_NAMES[s];
  if (/^#?[0-9a-f]{6}$/.test(s)) return '#' + s.replace(/^#/, '');
  if (/^#?[0-9a-f]{3}$/.test(s)) {
    const h = s.replace(/^#/, '');
    return '#' + h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  }
  return null;
}
function autoStoryColor(index?: any) {
  const n = STORY_PALETTE.length;
  return STORY_PALETTE[(((index || 0) % n) + n) % n];
}

configLayer = createConfig({ DEFAULT_INTEGRATION_VERIFY_TIMEOUT_MS, DELIVERY_MODES, execFileSync, fs, getProjectCategories, isTrackedBuildOutput: (...args: any[]) => warningsLayer?.isTrackedBuildOutput(...args), packageBuildOutputs: (...args: any[]) => warningsLayer?.packageBuildOutputs(...args) || [], packageRootForScope: (...args: any[]) => warningsLayer?.packageRootForScope(...args), path, projectRoutingProfile, readMeta, routingProfileEntries, MAX_INTEGRATION_VERIFY_TIMEOUT_MS, WORKTREE_SETUP_MAX_LENGTH, withMetaLock, putProject });


/* ------------------------------------------------------------------ *
 *  Plan document (SQ-1015)
 *
 *  A ticket asset with a reserved filename, so it inherits the existing
 *  asset machinery for free: project-move copy, delete cleanup, briefing
 *  attachment listing. Replace-whole-document, one current revision, no
 *  history — supersession is what a plan needs and what a comment thread
 *  cannot do without a second full copy declaring itself the replacement.
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 *  Tickets
 * ------------------------------------------------------------------ */

function parseTicketData(slug: string, data: unknown): any | null {
  try {
    const ticket = typeof data === 'string' ? JSON.parse(data) : data;
    return ticket && ticket.id ? applyDerivedRouting(normalizePreparedDispatch(ticket), { project: slug }) : null;
  } catch (_: any) {
    return null;
  }
}

function queryTickets(slug: string, opts: any = {}): any[] {
  const statuses = opts.status == null
    ? []
    : (Array.isArray(opts.status) ? opts.status : [opts.status]).map((status?: any) => String(status).toLowerCase());
  const unfiltered = opts.archived == null && statuses.length === 0 && opts.limit == null && !opts.offset;
  const cache = residentCache();
  const cacheKey = `tickets:${slug}`;
  if (unfiltered) {
    const cached = cache.snapshots.get(cacheKey);
    if (cached) return cloneCached(cached);
  }

  const clauses = ['project = ?'];
  const parameters: any[] = [slug];
  if (opts.archived != null) {
    clauses.push('archived = ?');
    parameters.push(opts.archived ? 1 : 0);
  }
  if (statuses.length) {
    clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
    parameters.push(...statuses);
  }
  let sql = `SELECT data FROM tickets WHERE ${clauses.join(' AND ')} ORDER BY ord DESC`;
  if (opts.limit != null) {
    sql += ' LIMIT ? OFFSET ?';
    parameters.push(Math.max(0, Math.floor(Number(opts.limit)) || 0), Math.max(0, Math.floor(Number(opts.offset)) || 0));
  }
  const tickets = db.selectRows(database(), sql, parameters)
    .map((row?: any) => parseTicketData(slug, row.data))
    .filter(Boolean);
  if (unfiltered) cache.snapshots.set(cacheKey, tickets);
  return cloneCached(tickets);
}

function countTickets(slug: string, opts: any = {}): number {
  const statuses = opts.status == null
    ? []
    : (Array.isArray(opts.status) ? opts.status : [opts.status]).map((status?: any) => String(status).toLowerCase());
  const clauses = ['project = ?'];
  const parameters: any[] = [slug];
  if (opts.archived != null) {
    clauses.push('archived = ?');
    parameters.push(opts.archived ? 1 : 0);
  }
  if (statuses.length) {
    clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
    parameters.push(...statuses);
  }
  const row = db.selectRow(database(), `SELECT COUNT(*) AS count FROM tickets WHERE ${clauses.join(' AND ')}`, parameters);
  return Number(row && row.count) || 0;
}

function listTickets(slug?: any) {
  return queryTickets(String(slug || ''));
}

// The sweep decides whether a worktree may be deleted, so every ticket it sees
// carries the claim-liveness answer with it. A done ticket whose executor is
// still holding the claim is still working in that tree.
function worktreeGcTickets(): any[] {
  return db.selectRows(database(), 'SELECT project, data FROM tickets')
    .map((row?: any) => {
      const ticket = parseTicketData(row.project, row.data);
      return ticket ? Object.assign({}, ticket, {
        project: row.project,
        claimLive: Boolean(ticket.claim && ticket.claim.by && !claimReleaseVerdict(ticket)),
      }) : null;
    })
    .filter(Boolean);
}

function worktreeGcProjects(currentSlug?: any, limit: number = 3): any[] {
  const projects = listProjects({ all: true }).filter((project?: any) => project && project.slug && project.path);
  if (!projects.length || limit < 1) return [];
  const current = String(currentSlug || '');
  const focused = projects.find((project?: any) => project.slug === current);
  const cursor = String(readGlobal('worktree-gc-project-cursor', '') || '');
  const start = Math.max(0, projects.findIndex((project?: any) => project.slug === cursor) + 1) % projects.length;
  const ordered = Array.from({ length: projects.length }, (_, index) => projects[(start + index) % projects.length]);
  const selected = focused ? [focused, ...ordered.filter((project?: any) => project.slug !== focused.slug)] : ordered;
  const result = selected.slice(0, Math.min(limit, projects.length));
  writeGlobal('worktree-gc-project-cursor', result[result.length - 1].slug);
  return result;
}

// Per-project companion to worktree-gc-project-cursor: the worktree the last sweep
// of this project finished assessing. The sweep resumes after it, which is what
// stops a permanently unremovable head of the candidate list from starving every
// tree behind it (SQ-267). Advisory — a lost cursor costs one repeated window.
function worktreeGcCandidateCursor(slug?: any): string {
  return String(readGlobal(`worktree-gc-candidate-cursor:${String(slug || '')}`, '') || '');
}

function recordWorktreeGcCandidateCursor(slug?: any, cursor?: any): void {
  const key = String(slug || '');
  if (!key) return;
  writeGlobal(`worktree-gc-candidate-cursor:${key}`, String(cursor || ''));
}

function listAllProjectTickets(archivedOnly: boolean = false): any[] {
  const cache = residentCache();
  const cacheKey = `all-project-tickets:${archivedOnly ? 'archived' : 'active'}`;
  const cached = cache.snapshots.get(cacheKey);
  if (cached) return cloneCached(cached);
  const rows = db.selectRows(database(), `
    WITH active_projects AS (
      SELECT
        p.slug,
        p.data,
        COALESCE(MAX(json_extract(all_t.data, '$.updatedAt')), json_extract(p.data, '$.createdAt'), '') AS last_activity
      FROM projects p
      LEFT JOIN tickets all_t ON all_t.project = p.slug
      WHERE json_extract(p.data, '$.archivedAt') IS NULL
      GROUP BY p.slug, p.data
    )
    SELECT
      tickets.data,
      active_projects.slug AS project,
      COALESCE(json_extract(active_projects.data, '$.name'), active_projects.slug) AS project_name
    FROM active_projects
    JOIN tickets ON tickets.project = active_projects.slug
    WHERE tickets.archived = ?
    ORDER BY active_projects.last_activity DESC, tickets.ord DESC
  `, [archivedOnly ? 1 : 0]);
  const tickets = rows
    .map((row?: any) => {
      const ticket = parseTicketData(row.project, row.data);
      return ticket ? Object.assign({}, ticket, { project: row.project, projectName: row.project_name }) : null;
    })
    .filter(Boolean);
  cache.snapshots.set(cacheKey, tickets);
  return cloneCached(tickets);
}

function getTicket(slug?: any, idOrRef?: any) {
  const wanted = String(idOrRef);
  const row = db.selectRow(
    database(),
    'SELECT data FROM tickets WHERE project = ? AND (id = ? OR upper(ref) = upper(?)) LIMIT 1',
    [String(slug || ''), wanted, wanted],
  );
  return row ? parseTicketData(String(slug || ''), row.data) : null;
}

// Every board where `ref` names a live-claimed, unarchived ticket, across all
// projects. A board call that omits `project` uses this to follow the caller's
// claim onto the board it was made on instead of silently resolving to the
// session cwd's board, where the same ref can name an unrelated ticket (SQ-284).
function liveClaimsForRef(ref?: any) {
  const wanted = String(ref == null ? '' : ref).trim();
  if (!wanted) return [];
  const rows = db.selectRows(
    database(),
    "SELECT project, data FROM tickets WHERE upper(ref) = upper(?) AND archived = 0 AND claim_by IS NOT NULL AND claim_by <> ''",
    [wanted],
  );
  const claims: any[] = [];
  for (const row of rows) {
    const slug = String(row.project || '');
    let ticket: any;
    try { ticket = parseTicketData(slug, row.data); } catch (_: any) { continue; }
    if (!ticket || !ticket.claim || !ticket.claim.by) continue;
    claims.push({
      slug,
      ref: ticket.ref,
      by: String(ticket.claim.by),
      sessionId: String(dispatchState(ticket)?.sessionId || '').trim() || null,
    });
  }
  return claims;
}

function coerceStatus(s?: any, fallback?: any) {
  s = String(s || '').toLowerCase();
  return VALID_STATUS.includes(s) ? s : fallback;
}

function requireStatus(s?: any) {
  const status = String(s).toLowerCase();
  if (!VALID_STATUS.includes(status)) {
    throw new Error(`Invalid status "${s}". Valid statuses: ${VALID_STATUS.join(', ')}. Deletion is not a status; use the MCP remove tool or CLI rm.`);
  }
  // add and update are the only callers. A park carries a park record and open questions in the
  // question log, so it cannot be typed into existence.
  if (status === PARK_STATUS) {
    throw new Error(`Status "${PARK_STATUS}" cannot be set by add or update. The executor holding the claim enters it with release({kind:"question"}) on an open question it asked, or by ending its turn after making ask's SendMessage; answering the last open question leaves it.`);
  }
  return status;
}
function coercePriority(p?: any, fallback?: any) {
  p = String(p || '').toLowerCase();
  return VALID_PRIORITY.includes(p) ? p : fallback;
}

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

function priorityRank(p?: any) {
  return Object.prototype.hasOwnProperty.call(PRIORITY_RANK, p) ? (PRIORITY_RANK[String(p)] ?? 9) : 9;
}

// The plugin-bundled stable executor receives the briefing and token in its prompt.
function stableExecutorName(ticket?: any, artifactMode = false) {
  if (!ticket || !ticket.model || !ticket.effort) throw new Error('dispatch executor requires a routable ticket.');
  const resolved = resolveExec(ticket.model, ticket.effort);
  if (!resolved || !resolved.agent) throw new Error(`no stable executor for ${ticket.model} at ${ticket.effort}.`);
  if (artifactMode || sharedTreeArtifactMode(ticket) || !dispatchReadOnly(ticket)) return resolved.agent;
  // resolveExec already resolved the read-only twin for whichever carriage is
  // live, so a published-id pin keeps its per-(model, effort) read-only name
  // instead of collapsing back onto the shared marker executor.
  if (resolved.readOnlyAgent) return resolved.readOnlyAgent;
  return resolved.backend === 'codex'
    ? stableReadOnlyDispatchName(ticket.effort)
    : stableReadOnlyClaudeName(ticket.effort);
}

// Prepare a ticket for dispatch: persist a fresh claim nonce and the stable
// executor name the claim guard requires. The briefing and token ride the spawn
// prompt, so no executor definition is written.
// Atomically claim a ticket for worker `by`. Refuses (ok:false) if the ticket is
// gone, already done, or actively claimed by someone else, unless that claim is
// stale or opts.force; on success it moves the ticket to "doing" unless opts.status is false.
const DIRECT_REASON_MIN_LENGTH = 20;

function isRoutedTicket(ticket?: any) {
  return Boolean(ticket && ticket.model && ticket.effort && ticket.exec);
}

// The executor name a claim refusal should name. A recorded dispatch is authoritative; without one, the name
// prepare WOULD record is, because `exec.agent` is the read-write dispatch name for every Codex route whether
// the ticket is readonly or not, and naming it sent readonly executors to spawn their read-write twin
// (SQ-2110, SQ-2205).
function expectedClaimExecutor(ticket?: any) {
  const prepared = canonicalPreparedDispatchExecutor(ticket);
  if (ticket?.dispatch?.executor || ticket?.dispatchExecutor) return prepared;
  return isRoutedTicket(ticket) ? stableExecutorName(ticket) : prepared;
}

function directReason(reason?: any) {
  const value = String(reason || '').trim();
  return value.length >= DIRECT_REASON_MIN_LENGTH ? value : null;
}

const INVALID_DIRECT_REASON_PATTERNS = [
  /context already loaded/i,
  /small change/i,
  /faster (?:myself|to do (?:it )?myself)/i,
  /(?:handoff|transfer) cost/i,
  /(?:needs?|requires?) (?:investigation|other[- ]file reading)/i,
  /(?:new behavior|new API(?: surface)?)/i,
  /failing test (?:does not|doesn't) pinpoint/i,
];

function directReasonAllowed(reason?: any) {
  return !INVALID_DIRECT_REASON_PATTERNS.some((pattern) => pattern.test(String(reason || '')));
}

function lifecycleBaseline(slug: any, ticket: any, purpose: 'dispatch' | 'wave' | 'submission') {
  const preparedAt = String(ticket.dispatch?.preparedAt || ticket.updatedAt || new Date().toISOString());
  const project = readMeta(slug);
  const projectPath = String(project?.path || '').trim();
  const revision = project?.sourceRevisionAdapter === FILESYSTEM_SNAPSHOT_ADAPTER
    ? filesystemSnapshotBaseline(slug, preparedAt)
    : Object.freeze({
      source: 'git',
      value: String(commitScope.headCommit(projectPath) || ticket.id || ticket.ref),
      observedAt: preparedAt,
    });
  return Object.freeze({ revision, purpose });
}

function recordLifecycleAttempt(ticket: any, attempt: any) {
  ticket.lifecycleAttempt = attempt;
  if (ticket.dispatch) ticket.dispatch.lifecycleAttempt = attempt;
}

function lifecycleAttemptFromFacts(slug: any, ticket: any, authority: any, purpose: 'dispatch' | 'wave' | 'submission', direct: boolean) {
  const persistedAttempt = ticket.lifecycleAttempt || ticket.dispatch?.lifecycleAttempt;
  const baseline = persistedAttempt?.baseline || lifecycleBaseline(slug, ticket, purpose);
  const preparedCompatibility = persistedAttempt?.preparedCompatibility || ticket.dispatch?.preparedCompatibility;
  let current: any = direct
    ? prepareDirectAttempt(baseline, persistedAttempt?.authority || authority)
    : prepareAttempt(baseline, persistedAttempt?.authority || authority, preparedCompatibility);
  const dispatch = ticket.dispatch;
  if (direct) {
    if (ticket.claim || ticket.submission) current = transitionAttempt(current, 'claim_direct');
  } else if (dispatch) {
    if (dispatch.launchedAt) current = transitionAttempt(current, 'launch');
    if (dispatch.boundAt || ticket.claim || ticket.submission) {
      current = transitionAttempt(current, current.state === 'launched' ? 'bind' : 'bind_claim_token');
    }
    if (ticket.claim || ticket.submission) current = transitionAttempt(current, 'claim');
  }
  if (ticket.submission) {
    for (const event of ['start_work', 'verify', 'submit'] as const) current = transitionAttempt(current, event);
  }
  const diagnostic = attemptDiagnostic(current);
  if (diagnostic) throw new Error(`lifecycle refused ${ticket.ref}: ${diagnostic.message}`);
  return current;
}

function liveRuntimeClaim(slug?: any, ticket?: any, by?: any) {
  const claimant = String(by || '').trim();
  if (!claimant) return null;
  for (const project of listProjects({ all: true })) {
    for (const candidate of listTickets(project.slug)) {
      const dispatch = dispatchState(candidate);
      if (project.slug === slug && candidate.id === ticket?.id) continue;
      if (!candidate.claim?.by || candidate.claim.by !== claimant || candidate.status === 'done' || !dispatch || dispatch.terminalAt || claimReclaimable(candidate)) continue;
      return candidate;
    }
  }
  return null;
}

function claimAdmission(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const ticket = getTicket(slug, idOrRef);
  if (!ticket) return { ok: false, reason: 'not_found' };
  if (opts.direct) return { ok: true, ticket, token: null };
  if (opts.effort != null) {
    const derivedEffort = ticket.effort || (CLAUDE_RUNTIMES.includes(ticket.model) ? 'low' : null);
    const claimedEffort = String(opts.effort).toLowerCase();
    if (derivedEffort && claimedEffort !== derivedEffort) {
      const resolved = resolveExec(ticket.model, derivedEffort);
      const expectedExecutor = expectedClaimExecutor(ticket) || (resolved && resolved.agent) || `sidequest-exec-${derivedEffort}`;
      return {
        ok: false,
        reason: 'effort_mismatch',
        ticket,
        derivedModel: ticket.model,
        derivedEffort,
        claimedEffort,
        expectedExecutor,
        message: `${ticket.ref} resolves to ${ticket.model}·${derivedEffort}, but ${claimedEffort} was requested. Run sidequest dispatch ${ticket.ref}, then spawn ${expectedExecutor}.`,
      };
    }
  }
  const token = dispatchTokenForRequest(opts.token, opts.tokenFile);
  if (!ticket.dispatchNonce) {
    if (!opts.executor || !ticket.exec || ticket.exec.backend !== 'codex') return { ok: true, ticket, token };
    const expectedExecutor = expectedClaimExecutor(ticket);
    if (opts.executor === expectedExecutor) return { ok: true, ticket, token };
    return {
      ok: false,
      reason: 'executor_mismatch',
      ticket,
      derivedModel: ticket.model,
      derivedEffort: ticket.effort,
      executor: opts.executor,
      expectedExecutor,
      message: `${ticket.ref} resolves to ${ticket.exec.runsLabel} · ${ticket.effort} (${ticket.exec.backend}), but ${opts.executor} is not its generated executor. Run sidequest dispatch ${ticket.ref}, then spawn ${expectedExecutor}.`,
    };
  }
  if (!dispatchTokenMatches(ticket.dispatchNonce, token)) {
    if (isSupersededDispatchToken(ticket, token)) {
      return {
        ok: false,
        reason: 'token',
        ticket,
        message: `${ticket.ref}'s dispatch was superseded by a newer preparation. Re-read this dispatch's token from its own briefing before claiming.`,
      };
    }
    return { ok: false, reason: 'token', ticket };
  }
  const preparedExecutor = canonicalPreparedDispatchExecutor(ticket);
  if (opts.executor !== preparedExecutor) {
    return {
      ok: false,
      reason: 'executor_mismatch',
      ticket,
      derivedModel: ticket.model,
      derivedEffort: ticket.effort,
      executor: opts.executor || null,
      expectedExecutor: preparedExecutor,
      message: `${ticket.ref} has a prepared dispatch for ${preparedExecutor}, not ${opts.executor || 'this executor'}. Re-run sidequest dispatch ${ticket.ref} and claim with its returned executor and token.`,
    };
  }
  return { ok: true, ticket, token };
}

function bindClaimRuntimeIdentity(slug?: any, idOrRef?: any, opts?: any) {
  const agentId = String(opts?.agentId || '').trim();
  const found = getTicket(slug, idOrRef);
  if (!agentId || !found) return { ok: false, reason: !found ? 'not_found' : 'missing_identity' };
  // SQ-324. The claim is the only place both halves of the pairing are known at once: the dispatch token
  // says which ticket this runtime holds, and the hook's cwd says which checkout it is standing in. Creation
  // had neither and attributed its leases in board order, so a concurrent fan-out left leases crossed, and
  // binding here without consulting the checkout was what made a crossed lease authoritative — the executor
  // then learned of it from an Edit refusal that could only talk about paths. Reconciled before the ticket
  // lock, because the corrective exchange takes that lock itself.
  const reconciled = claimWorktreeReconciliation(slug, found.id, {
    sessionId: opts?.sessionId,
    agentId,
    observedWorktree: opts?.observedWorktree,
    observedCheckout: opts?.observedCheckout,
  });
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    if (!ticket) return { ok: false, reason: 'not_found' };
    const admission = claimAdmission(slug, ticket.id, opts);
    if (!admission.ok) return admission;
    const state = dispatchState(ticket);
    if (!state || state.terminalAt || !['prepared', 'launched', 'claimed'].includes(state.outcome)) {
      return { ok: false, reason: 'dispatch_unavailable', ticket };
    }
    // What binds here is the runtime the harness reported (agent_id from hook
    // stdin) to the claim the dispatch token authorizes. The token is the
    // per-dispatch credential: each executor is handed only its own, so a
    // sibling can present another dispatch's token only by reading a file it
    // was never given, which is the same class as importing the store and sits
    // outside this boundary. What the store CAN check is that the runtime
    // belongs to the session that prepared the reservation (hook stdin cannot
    // name an agent_name; Claude Code's hook schema carries agent_id and
    // agent_type only), the same match dispatchCanBindRuntimeIdentity requires.
    const sessionId = String(opts?.sessionId || '').trim();
    if (!sessionId || String(state.sessionId || '').trim() !== sessionId) {
      return { ok: false, reason: 'session_mismatch', ticket };
    }
    const boundAgentId = String(state.agentId || '').trim();
    if (boundAgentId && boundAgentId !== agentId) {
      return { ok: false, reason: 'runtime_identity_mismatch', ticket };
    }
    const now = new Date().toISOString();
    // A lease that cannot be made to agree with the claiming runtime's own checkout is recorded rather than
    // thrown away: this runs in a PreToolUse hook, which may not deny the claim, so claimTicket raises it.
    if (!reconciled.ok) {
      recordClaimWorktreeRefusal(ticket, state, agentId, reconciled, now);
      putTicket(slug, ticket);
      return { ok: false, reason: reconciled.reason, ticket, leased: reconciled.leased || null, observed: reconciled.observed || null };
    }
    if (!recordDispatchRuntimeIdentity(slug, state, agentId, null, now, reconciled.facts)) {
      return { ok: false, reason: 'runtime_identity_mismatch', ticket };
    }
    if (reconciled.facts || reconciled.proven) recordProvenLeaseOccupancy(state, agentId, now);
    clearClaimWorktreeRefusal(state);
    state.bindSource = 'claim_runtime_identity';
    stampDispatchEvent(ticket, 'claim-runtime-identity', now);
    putTicket(slug, ticket);
    return { ok: true, ticket, exchangedWith: reconciled.exchangedWith || null };
  });
}

function claimTicket(slug?: any, idOrRef?: any, by?: any, opts?: any) {
  opts = opts || {};
  by = String(by || 'agent');
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  const result = withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id); // fresh read, under the lock
    if (!t) return { ok: false, reason: 'not_found' };
    // A bound candidate is frozen for its review: reclaiming it would let the
    // implementer resume or amend the exact revision under audit.
    const candidateReview = submissionReviewRelation(slug, t);
    if (candidateReview) {
      return {
        ok: false,
        reason: 'candidate_review_locked',
        ticket: t,
        message: reviewLockMessage('claim', t, candidateReview),
      };
    }
    const delay = testClaimLockDelayMs();
    if (delay) busyWait(delay);
    // A park waits on the user, and that is the actionable refusal, so it precedes every other one.
    // Only a held park's own holder may touch its claim; a released park is claimed again only
    // after the last answer moves it to todo.
    if (t.status === PARK_STATUS && !(t.park?.mode === 'held' && t.claim && t.claim.by === by)) {
      return { ok: false, reason: 'awaiting_user', ticket: t, message: `${t.ref} is parked (${t.park?.mode || 'released'}) on open questions to the user; pulse({ref:"${t.ref}"}) lists them. Answer each with answer({ref:"${t.ref}", ...}), or answer({decline:true}) to let the executor ask at runtime; the last answer unparks it.` };
    }
    const directClaimReason = directReason(opts.reason);
    if (opts.direct && isRoutedTicket(t) && !directClaimReason) return { ok: false, reason: 'direct_reason_required', ticket: t };
    if (opts.direct && isRoutedTicket(t) && !directReasonAllowed(directClaimReason)) return { ok: false, reason: 'direct_not_allowed', ticket: t, expectedExecutor: expectedClaimExecutor(t) };
    const admission = claimAdmission(slug, found.id, opts);
    if (!admission.ok) return admission;
    const currentDispatch = dispatchState(t);
    const terminalDispatch = Boolean(currentDispatch?.terminalAt && currentDispatch?.outcome);
    if (opts.direct && t.dispatchNonce && !terminalDispatch) return { ok: false, reason: 'direct_conflict', ticket: t };
    if (opts.direct && t.dispatchNonce && terminalDispatch && !opts.force) return { ok: false, reason: 'terminal_claim_takeover_required', ticket: t };
    if (!opts.direct && isRoutedTicket(t) && !t.dispatchNonce) return { ok: false, reason: 'dispatch_required', ticket: t };
    if (currentDispatch?.preparedCompatibility?.pluginInstall && t.dispatchNonce) {
      const currentInstall = checkSidequestInstall(readMeta(slug)?.path || '');
      if (preparedCompatibilityHasProvenMismatch(currentDispatch, currentInstall)) {
        const retired = retirePreparedCompatibilityStaleAttempt(slug, t);
        return {
          ok: false,
          reason: 'prepared_compatibility_stale',
          ticket: retired,
          message: `claim: refused ${t.ref}; its prepared Sidequest install snapshot is stale, so this dispatch attempt was retired. Stop without claiming; the orchestrator can dispatch a fresh token.`,
        };
      }
    }
    if (t.status === 'done') return { ok: false, reason: 'done', ticket: t };
    const now = new Date().toISOString();
    const lifecycleAuthority = { actor: by, operation: 'claim', sessionId: opts.sessionId || null };
    const directExecution = opts.direct || !currentDispatch;
    let activeAttempt = directExecution
      ? lifecycleAttemptFromFacts(slug, t, lifecycleAuthority, 'dispatch', true)
      : lifecycleAttemptFromFacts(slug, t, lifecycleAuthority, 'dispatch', false);
    if (!directExecution && opts.requireBoundAgent && currentDispatch && activeAttempt.state === 'prepared') {
      const boundAttempt = bindDispatchClaimToken(currentDispatch, activeAttempt, opts.sessionId, opts.executor, now);
      if (boundAttempt) activeAttempt = boundAttempt;
    }
    if (!directExecution && opts.requireBoundAgent && currentDispatch && activeAttempt.state === 'launched' && !currentDispatch.boundAt) {
      const boundAttempt = bindDispatchClaimToken(currentDispatch, activeAttempt, opts.sessionId, opts.executor, now);
      if (boundAttempt) activeAttempt = boundAttempt;
    }
    if (!directExecution && !opts.requireBoundAgent && ['prepared', 'launched'].includes(activeAttempt.state)) {
      activeAttempt = transitionAttempt(activeAttempt, 'bind_claim_token');
    }
    if (!directExecution && opts.requireBoundAgent && activeAttempt.state !== 'bound' && activeAttempt.state !== 'claimed') {
      currentDispatch.failedClaimSurrender = {
        by,
        executor: String(opts.executor || ''),
        sessionId: opts.sessionId ? String(opts.sessionId) : null,
        tokenDigest: dispatchTokenDigest(admission.token),
        tokenPrefix: dispatchTokenPrefix(admission.token),
        at: now,
      };
      stampDispatchEvent(t, opts.source || 'claim', now);
      putTicket(slug, t);
      queueEventNotification(slug, t, t.lastEventType, t.lastEventSource);
      return {
        ok: false,
        reason: 'unbound_dispatch',
        ticket: t,
        message: `claim: refused ${t.ref}; this runtime presented the current token and executor but did not bind to the prepared dispatch. ${by} may immediately release this attempt with kind technical_blocker, using this refusal as the command/output evidence and the same session identity when one was supplied, then stop.`,
      };
    }
    // SQ-324. A dispatch whose write lease does not point at its own executor's checkout can do nothing: the
    // worktree guard refuses the leased checkout and the lease guard refuses the one the executor is in. It
    // used to surface as that pair of contradictory Edit refusals AFTER the claim succeeded, neither able to
    // name the ticket whose lease was wrong. Refused here instead, naming both paths, and authorized to
    // surrender the same way an unbound runtime is: an instruction to release is worthless if the release is
    // then refused as another runtime's attempt, which is how the recorded incident reached a dead end.
    const crossedLease = !directExecution && opts.requireBoundAgent && currentDispatch
      ? claimWorktreeLeaseRefusal(t, currentDispatch)
      : null;
    if (crossedLease) {
      currentDispatch.failedClaimSurrender = {
        by,
        executor: String(opts.executor || ''),
        sessionId: opts.sessionId ? String(opts.sessionId) : null,
        tokenDigest: dispatchTokenDigest(admission.token),
        tokenPrefix: dispatchTokenPrefix(admission.token),
        at: now,
      };
      stampDispatchEvent(t, opts.source || 'claim', now);
      putTicket(slug, t);
      queueEventNotification(slug, t, t.lastEventType, t.lastEventSource);
      return { ok: false, reason: crossedLease.reason, ticket: t, message: crossedLease.message };
    }
    if (currentDispatch?.resumedAt && isolatedDispatchWorktreeMissing(currentDispatch)) return { ok: false, reason: 'worktree_missing', ticket: t };
    // Submitted work awaits the orchestrator's publish transaction, not another
    // executor: re-claiming it would fork the already-verified commit. The
    // orchestrator clears the submission first when rework is genuinely wanted.
    if (pendingSubmission(t) && !opts.force) return { ok: false, reason: 'submitted', ticket: t, submission: t.submission };
    const held = t.claim;
    if (held && held.by && held.by !== by && !claimReclaimable(t) && !opts.force) {
      return { ok: false, reason: 'claimed', ticket: t, claim: held };
    }
    const runtimeClaim = !opts.direct && !opts.force
      ? liveRuntimeClaim(slug, t, by)
      : null;
    if (runtimeClaim) {
      return {
        ok: false,
        reason: 'runtime_claimed',
        ticket: t,
        claim: runtimeClaim.claim,
        message: `claim: refused ${t.ref}; this runtime already holds ${runtimeClaim.ref}. One runtime may hold one live ticket claim. The orchestration session must dispatch any review or follow-up.`,
      };
    }
    const claimRuntime = currentDispatch ? {
      sessionId: currentDispatch.sessionId || opts.sessionId || null,
      executor: currentDispatch.executor || null,
      agentId: currentDispatch.agentId || null,
      agentName: currentDispatch.agentName || null,
    } : opts.sessionId ? {
      sessionId: String(opts.sessionId),
      executor: null,
      agentId: null,
      agentName: null,
    } : null;
    t.claim = {
      by,
      at: now,
      generation: crypto.randomUUID(),
      ...(claimRuntime ? { runtime: claimRuntime } : {}),
    };
    if (opts.direct && opts.force && terminalDispatch && held?.by && held.by !== by) {
      t.claimTakeover = {
        by,
        at: now,
        previousBy: held.by,
        evidence: {
          outcome: currentDispatch.outcome,
          terminalAt: currentDispatch.terminalAt,
          terminalSource: currentDispatch.terminalSource || null,
        },
      };
    }
    if (t.storyId && !Number.isInteger(t.dispatch?.storyLogRevision)) {
      const story = getStory(slug, t.storyId);
      if (story) t.storyLogSeenSeq = Number(story.logRevision) || 0;
    }
    t.claimRelease = null; // a fresh claim supersedes any auto-release provenance
    if (opts.direct && isRoutedTicket(t)) {
      t.directClaim = {
        by,
        at: now,
        model: t.model,
        effort: t.effort,
        executor: opts.executor ? String(opts.executor) : null,
        source: opts.source ? String(opts.source) : 'store',
        reason: directReason(opts.reason),
      };
    }
    const state = dispatchState(t);
    if (state) {
      delete state.failedClaimSurrender;
      state.sessionId = opts.sessionId ? String(opts.sessionId) : state.sessionId || null;
      state.claimedAt = now;
      state.outcome = 'claimed';
    }
    const previousStatus = t.status;
    const preClaimAttempt = activeAttempt;
    if (directExecution && preClaimAttempt.state !== 'prepared' && preClaimAttempt.state !== 'claimed') {
      return { ok: false, reason: 'invalid_transition', ticket: t, message: 'Cannot directly claim an attempt after execution started.' };
    }
    if (!directExecution && preClaimAttempt.state !== 'bound' && preClaimAttempt.state !== 'claimed') {
      return { ok: false, reason: 'invalid_transition', ticket: t, message: 'Cannot claim a dispatched attempt before it is bound.' };
    }
    const claimedAttempt = preClaimAttempt.state === 'claimed'
      ? preClaimAttempt
      : transitionAttempt(preClaimAttempt, directExecution ? 'claim_direct' : 'claim');
    const claimDiagnostic = attemptDiagnostic(claimedAttempt);
    if (claimDiagnostic) return { ok: false, reason: claimDiagnostic.code, ticket: t, message: claimDiagnostic.message };
    recordLifecycleAttempt(t, claimedAttempt);
    if (opts.status !== false) t.status = coerceStatus(opts.status || 'doing', t.status);
    if (t.status !== previousStatus) t.statusTransition = { from: previousStatus, to: t.status, at: now };
    if (state) stampDispatchEvent(t, opts.source || 'cli', now);
    else {
      t.lastEventType = 'status';
      t.lastEventSource = opts.source ? String(opts.source) : 'cli';
      t.updatedAt = now;
    }
    putTicket(slug, t);
    // Tie this claim to the worker's session so a SessionEnd/SubagentStop hook can
    // release it immediately instead of waiting out the TTL. No-op without a session id.
    if (opts.sessionId) registerWorker(opts.sessionId, slug, t.id, by);
    queueEventNotification(slug, t, t.lastEventType, t.lastEventSource);
    return { ok: true, ticket: t };
  });
  if (result.reason !== 'busy' || opts.force) return result;
  const t = getTicket(slug, found.id);
  const held = t && t.claim;
  if (held && held.by && held.by !== by && !claimReclaimable(t)) {
    return { ok: false, reason: 'claimed', ticket: t, claim: held };
  }
  return result;
}

function nullableText(value?: any) {
  const text = value == null ? '' : String(value).trim();
  return text || null;
}

function oracleMarker(dispatch?: any, opts?: any, at?: any) {
  const ask = nullableText(opts && opts.oracle);
  if (!ask) return null;
  const round = Number(dispatch && dispatch.launchSeq);
  if (!Number.isInteger(round) || round < 1) {
    throw new Error('oracle release requires an active dispatched round');
  }
  return {
    round,
    at,
    candidate: nullableText(opts && opts.candidate),
    deliverable: nullableText(opts && opts.deliverable),
    ask,
  };
}

function clearOracleMarker(ticket?: any) {
  if (!ticket || !ticket.oracle) return false;
  ticket.oracle = null;
  return true;
}

function failedClaimCanSurrender(ticket?: any, dispatch?: any, by?: any, opts?: any) {
  const authorization = dispatch?.failedClaimSurrender;
  const nonce = String(ticket?.dispatchNonce || '').trim();
  if (!authorization || !nonce || opts?.releaseKind !== 'technical_blocker') return false;
  if (String(authorization.by || '') !== String(by || '')) return false;
  if (String(authorization.executor || '') !== String(dispatch?.executor || '')) return false;
  if (String(authorization.tokenDigest || '') !== dispatchTokenDigest(nonce)) return false;
  const authorizedSessionId = String(authorization.sessionId || '').trim();
  return !authorizedSessionId || authorizedSessionId === String(opts?.sessionId || '').trim();
}

// Release a claim. Only the owner or a reclaimable claim may release it.
// force can reopen the owner's pending submission, never bypass ownership.
function releaseTicket(slug?: any, idOrRef?: any, by?: any, opts?: any) {
  opts = opts || {};
  by = String(by || 'agent');
  const releaseComment = opts.releaseComment ? prepareComment(opts.releaseComment) : null;
  if (releaseComment && !releaseComment.ok) throw new Error(`release comment ${releaseComment.reason}`);
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  const result = withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id);
    if (!t) return { ok: false, reason: 'not_found' };
    // A ticket that finished is done — never yanked back to another status by a
    // release racing behind it. This closes a TOCTOU window: a caller (notably
    // reconcileSession, which pre-checks status on an unlocked read taken before
    // it could get this lock) can be scheduled between a completeTicket() clearing
    // the claim and this fresh read; without this guard, the empty claim would
    // vacuously pass the ownership check below and opts.status would stomp the
    // ticket straight back to "todo", silently un-completing finished work.
    // Mirrors claimTicket's own "done" refusal just above.
    if (t.status === 'done' && !opts.force) {
      const completion = t.completion;
      const key = completion && [t.id, completion.claimAt || completion.at, by, 'done'].join(':');
      if (opts.status === 'done' && completion && completion.key === key && completion.by === by && completion.state === 'done') {
        const comment = Array.isArray(t.comments) && completion.commentId
          ? t.comments.find((entry?: any) => entry.id === completion.commentId) || null
          : null;
        return { ok: true, idempotent: true, ticket: t, comment };
      }
      return { ok: false, reason: 'done', ticket: t };
    }
    const held = t.claim;
    const heldOwner = String(held?.by || '').trim();
    const submissionOwner = String(t.submission?.by || '').trim();
    const controlPlaneDone = opts.status === 'done' && opts.completionAuthority === CONTROL_PLANE_COMPLETION;
    // A pending submission is the ready-for-integration queue: release --status
    // todo used to apply the status flip and leave the submission sitting there,
    // so the next claim kept refusing it as already-submitted even though the
    // ticket looked reopened (SQ-1010). --force on a reopen means "reject the
    // submission", not "look past it" — clear it as part of the explicit
    // reopen instead of silently wedging the ticket again.
    let reopenedSubmission: any = null;
    if (opts.status && pendingSubmission(t)) {
      const reopenStatus = coerceStatus(opts.status, t.status);
      if (reopenStatus !== 'done') {
        if (!opts.force) {
          return {
            ok: false,
            reason: 'pending_submission',
            ticket: t,
            submission: t.submission,
            message: `${heldOwner ? '' : `${t.ref} has no claim to release. `}${t.ref} has a pending submission (commit ${String(t.submission.commit).slice(0, 12)}) parked READY_FOR_INTEGRATION. release cannot move it to "${reopenStatus}" and leave the submission in place. For a review rejection, use \`sidequest rework ${t.ref} --by ${t.submission.by ? t.submission.by : '<candidate-owner>'} --review <evidence> --reason "what needs repair"\` (by is the candidate owner, never the reviewer), then dispatch the ticket for repair. When a reviewed candidate already landed through an external conflict resolution, use the integrate route with deliveryCommit and reason. It verifies the named reachable delivery against the submitted content and merged tree before closing. Candidate-owner \`--force\` and \`submit --clear\` intentionally drop the candidate and are only for an integration bounce.`,
          };
        }
        reopenedSubmission = t.submission;
      }
    }
    const executorDone = opts.status === 'done' && !controlPlaneDone;
    const dispatch = dispatchState(t);
    const artifactDispatch = sharedTreeArtifactMode(t);
    const declaredFiles = dispatch && Array.isArray(dispatch.declaredFiles) ? dispatch.declaredFiles : normalizeFiles(t.files);
    // Held is held. Closeout never consults a clock: an executor that actually
    // did the work must always be able to hand it in, 5 minutes or 5 hours in.
    const liveClaim = Boolean(held && held.by);
    const activeDispatch = Boolean(t.dispatchNonce || (dispatch && !dispatch.terminalAt));
    const surrenderingFailedClaim = !liveClaim && activeDispatch && failedClaimCanSurrender(t, dispatch, by, opts);
    if (!liveClaim && activeDispatch && !surrenderingFailedClaim && !opts.force) {
      const foundState = dispatch?.outcome || (t.dispatchNonce ? 'prepared' : 'unknown');
      return {
        ok: false,
        reason: 'unclaimed_active_dispatch',
        message: `${t.ref} has an active ${foundState} dispatch but no claim owned by ${by}. Do not release another runtime's attempt. A claimant whose current token and executor were accepted but whose runtime could not bind receives an unbound_dispatch refusal that authorizes the same claimant to release with kind technical_blocker. Otherwise wait for the current attempt's terminal hook, then have the orchestrator dispatch once from todo. recoveryEvidence applies only when a prepared, launched, or bound dispatch never claimed and terminal-agent evidence confirms that runtime ended. After a terminal dispatch, deliver verified landed work through \`sidequest groomClose ${t.ref} --by <integrator> --deliveryCommit <sha>\`.`,
        ticket: t,
      };
    }
    const activeArtifactDispatch = artifactDispatch && liveClaim && activeDispatch;
    const activeWorkingTreeDelivery = dispatch?.workingTreeDelivery === true && liveClaim && activeDispatch;
    const activeNonRepoOutput = dispatch?.nonRepoOutput === true && liveClaim && activeDispatch;
    const readonlyDispatch = dispatch?.readonly === true || isReadOnlyExecutor(dispatch?.executor);
    const activeReadOnlyDispatch = readonlyDispatch && liveClaim && activeDispatch;
    const terminalReadOnlyOracle = readonlyDispatch && t.release?.kind === 'oracle';
    let sharedTreeCommittedScope = false;
    let completionDelta: any = null;
    // Ahead of the scope check on purpose: a review sitting on another commit reports that tree's files as dirty
    // or committed scope, and telling a readonly reviewer to commit or restore them is advice it cannot take
    // (SQ-2207). It also only reports them when the drift happens to touch a declared file, so the wrong tree has
    // to be named on its own.
    if (executorDone && liveClaim && activeDispatch) {
      const reviewTree = reviewCandidateTreeRefusal(slug, t);
      if (reviewTree) return Object.assign({ ticket: t }, reviewTree);
    }
    if (executorDone && liveClaim && activeDispatch) {
      completionDelta = dispatchDelta(slug, t);
      if (completionDelta.ok && !activeArtifactDispatch) {
        const scopedCommitted = completionDelta.committed.filter((file: string) => commitScope.isInScope(file, declaredFiles));
        sharedTreeCommittedScope = dispatch?.sharedTree === true && scopedCommitted.length > 0;
        const scopedWorking = completionDelta.working.filter((file: string) => commitScope.isInScope(file, declaredFiles));
        // A restricted read-only executor cannot own shared-checkout changes; siblings must remain free to commit during its run.
        const sharedTreeReadOnly = activeReadOnlyDispatch && dispatch?.sharedTree === true;
        const scopedChanges = activeReadOnlyDispatch && !sharedTreeReadOnly
          ? Array.from(new Set([...scopedWorking, ...scopedCommitted]))
          : [];
        if (scopedChanges.length) {
          const paths = scopedChanges.sort();
          const mode = activeReadOnlyDispatch ? 'read-only dispatch' : 'declared scope';
          return {
            ok: false,
            reason: 'done_scope_violation',
            message: `${t.ref} cannot close with done: ${mode} has dirty or committed paths inside its declared scope since dispatch base: ${paths.join(', ')}. Scoped-commit work that belongs to this ticket after a scope request, or restore the paths that do not.`,
            ticket: t,
            unscopedPaths: paths,
          };
        }
      }
    }
    if (executorDone && activeArtifactDispatch) {
      const scopeCheck = artifactScopeCheck(slug, t, dispatch);
      if (!scopeCheck.ok) return Object.assign({ ticket: t }, scopeCheck);
    }
    if (executorDone && activeWorkingTreeDelivery) {
      let delivery;
      try {
        delivery = workingTreeDeliveryCloseout(slug, t, completionDelta);
      } catch (error: any) {
        return { ok: false, reason: 'working_tree_delivery_unavailable', ticket: t, message: `${t.ref} cannot inspect its working-tree deliverable: ${error?.message || error}` };
      }
      if (!delivery.ok) return Object.assign({ ticket: t }, delivery);
      const verification = workingTreeVerification(t, delivery.candidate);
      if (!verification.ok) return Object.assign({ ticket: t }, verification);
      opts.completionProvenance = {
        purpose: 'working-tree',
        workingTree: {
          candidate: delivery.candidate,
          changedPaths: delivery.changedPaths,
          verification: verification.verification,
        },
      };
    }
    // Never let an executor discover at closeout that its work is unfilable with
    // no route forward: name the auto-release and the exact recovery.
    if (executorDone && !liveClaim && t.claimRelease) {
      return {
        ok: false,
        reason: 'claim_released',
        message: autoReleasedClaimMessage(t.ref, t.claimRelease),
        ticket: t,
        claimRelease: t.claimRelease,
      };
    }
    // A dispatch executor can be read-only even when the ticket's category is
    // normally writable. Its recorded identity controls an active closeout and
    // the terminal oracle closeout that follows an already-released review.
    const provenNoOp = opts.cleanDeclaredScope === true || Boolean(dispatch?.noOpRelease);
    if (executorDone && dispatch && declaredFiles.length && !provenNoOp && !sharedTreeCommittedScope && !activeReadOnlyDispatch && !terminalReadOnlyOracle && !activeArtifactDispatch && !activeWorkingTreeDelivery && !activeNonRepoOutput) {
      return {
        ok: false,
        reason: 'submission_required',
        message: `${t.ref} has routed repository write scope. Its executor must commit and submit verified changes. A read-only dispatch may close with done, but readonly:false selects this write path unless the recorded last executor is read-only. If the ticket contract forbids commits, set workingTreeDelivery:true before dispatch and run it in the shared checkout; done then records its declared working-tree paths and matching pinned verify-capture. A clean declared scope may close as an external-deliverable completion only when the ticket explicitly sets externalDeliverable:true. The orchestrator can set that flag through update during this claim; then run the pinned command through the dispatched verify-capture wrapper for the current dispatch attempt and revision, and repeat done. Dirty or committed declared paths still require commit and submit. After a terminal dispatch, deliver verified landed work through \`sidequest groomClose ${t.ref} --by <integrator> --deliveryCommit <sha>\`.`,
        ticket: t,
      };
    }
    if (executorDone && liveClaim && activeDispatch) {
      const completion = completionTreeCheck(slug, t, { explicitNoOp: opts.cleanDeclaredScope === true });
      if (!completion.ok) return Object.assign({ ticket: t }, completion);
      if (!completionDelta?.ok && dispatch?.sharedTree === true && dispatch?.baseCommit) {
        return {
          ok: false,
          reason: 'dispatch_delta_unavailable',
          message: `${t.ref} cannot inspect the full dispatch delta before done closeout. Restore the dispatch worktree or release the ticket and dispatch again.`,
          ticket: t,
        };
      }
    }
    const expectedClaim = opts.expectedClaim;
    if (expectedClaim && (!held?.by || held.by !== expectedClaim.by || held.at !== expectedClaim.at)) {
      return { ok: false, reason: 'claim_changed', ticket: t, claim: held || null };
    }
    const bypassOwnership = controlPlaneDone && opts.completionAuthority === CONTROL_PLANE_COMPLETION;
    if (!bypassOwnership && submissionOwner && submissionOwner !== by) {
      return { ok: false, reason: 'not_owner', ticket: t, submission: t.submission, ...(held ? { claim: held } : {}) };
    }
    // A claim taken from a holder who is not the caller.
    //
    // SQ-1711 hardened this: a bare `force` must never release a foreign live
    // claim, because that is claim theft between peers. That stays true — a
    // reasonless force still falls through to the `not_owner` refusal below and
    // writes nothing. What SQ-1711 could not prevent is the unlabelled door: a
    // caller passing the HOLDER'S OWN id already releases the claim, leaves no
    // trace that it was a takeover, and records the departed executor as the
    // actor. That is what an operator with a dead executor was reduced to.
    //
    // So the takeover exists, but only when it is evidenced. The reason is the
    // gate, and `claimRelease.kind: "forced"` with `takenFrom` below is the
    // record that makes it distinguishable from a self-release — which is the
    // property impersonation destroys and a bare force never had.
    const forcedTakeoverEvidence = String(opts.releaseReason || '').trim();
    const forcedTakeover = Boolean(opts.force || opts.forceClaimTakeover)
      && Boolean(forcedTakeoverEvidence)
      && heldOwner && heldOwner !== by && !claimReclaimable(t);
    // Measured while the claim still exists: the stamp below runs after t.claim
    // is cleared, at which point the idle age is no longer computable.
    const forcedTakeoverIdleMs = forcedTakeover ? claimIdleAge(t, Date.now()) : Number.NaN;
    if (!bypassOwnership && !forcedTakeover && heldOwner && heldOwner !== by && !claimReclaimable(t)) {
      const skip = claimSkipReason(t);
      return {
        ok: false,
        reason: 'not_owner',
        ticket: t,
        claim: held,
        message: `${t.ref} is claimed by "${heldOwner}" rather than you, and the board does not call that claim reclaimable: ${skip ? skip.reason : 'it is live.'} ${forcedClaimReleaseGuidance(t.ref, heldOwner)}`,
      };
    }
    const oracleRequested = nullableText(opts.oracle);
    const oracleRelease = opts.releaseKind === 'oracle';
    if (oracleRelease && !oracleRequested) throw new Error('oracle release requires a non-empty oracle ask');
    if (oracleRequested && !oracleRelease) throw new Error('oracle ask requires release kind oracle');
    if (oracleRelease && coerceStatus(opts.status || 'awaiting-oracle', t.status) !== 'awaiting-oracle') {
      throw new Error('oracle release must set the ticket to awaiting-oracle');
    }
    if (oracleRelease && t.oracle && !t.oracle.verdict) {
      throw new Error('ticket already awaits an oracle verdict');
    }
    if (oracleRequested) oracleMarker(dispatch, opts, null);
    // US-8 park (story contract U1). `question` parks the holder's own claim on an open blocking
    // question it asked. A detach is a backstop release (the sweep's verdict, the owner's
    // SessionEnd, a terminal observed stop, or an explicit parkDetach) of a ticket that is parked
    // or whose claim asked an open blocking question: it gives the claim up but keeps the ticket
    // parked as `released`, never `todo`, because the question still waits on the user.
    const questionRelease = opts.releaseKind === 'question';
    const requestedStatus = opts.status ? coerceStatus(opts.status, null) : null;
    if (questionRelease && requestedStatus && requestedStatus !== PARK_STATUS) {
      throw new Error(`question release must set the ticket to ${PARK_STATUS}`);
    }
    const parkStates = parkQuestionStates(slug, t.ref);
    const openParkQuestions = openBlockingQuestions(parkStates);
    const detachRelease = !questionRelease && !oracleRelease && requestedStatus === 'todo'
      && (opts.requireReleaseVerdict === true || opts.claimRelease?.kind === 'session_ended' || opts.parkDetach === true);
    const claimAskedQuestions = liveClaim ? heldParkQuestions(parkStates, held, { requireSent: false }) : [];
    const detachToPark = detachRelease && openParkQuestions.length > 0
      && (t.status === PARK_STATUS || claimAskedQuestions.length > 0);
    if (requestedStatus === PARK_STATUS && !questionRelease && !detachToPark) {
      throw new Error(`release cannot set ${PARK_STATUS} without kind "question"; that kind parks the holder's claim on an open question it asked.`);
    }
    if (questionRelease) {
      if (!liveClaim || heldOwner !== by) {
        return { ok: false, reason: 'not_claimed', ticket: t, message: `Only the executor holding ${t.ref}'s claim may park it on a question.` };
      }
      if (!openParkQuestions.length) {
        return {
          ok: false,
          reason: 'no_open_question',
          ticket: t,
          message: `${t.ref} has no open blocking question in its question log, so there is nothing to park on. Ask first with ask({ref:"${t.ref}", ...}) and make the SendMessage it returns; release kind "question" only parks on a question that is already open.`,
        };
      }
      const writableDispatch = Boolean(dispatch) && !readonlyDispatch;
      const checkpointAtMs = Date.parse(t.checkpoint?.at);
      const claimAtMs = Date.parse(held?.at);
      const checkpointed = Boolean(t.checkpoint) && t.checkpoint.by === by
        && (!Number.isFinite(claimAtMs) || (Number.isFinite(checkpointAtMs) && checkpointAtMs >= claimAtMs));
      if (writableDispatch && !checkpointed) {
        return {
          ok: false,
          reason: 'checkpoint_required',
          ticket: t,
          message: `${t.ref} is write-capable work, and a released park gives up the claim. Record a checkpoint first with checkpoint({ref:"${t.ref}", by:"${by}", commit or worktree, verify}), so the dispatch after the answer resumes this retained work, then release with kind "question" again.`,
        };
      }
    }
    // The sweep decides on an unlocked snapshot; re-check under the lock so a
    // claim that came back to life in between is never released out from under it.
    if (opts.requireReleaseVerdict) {
      if (!claimReleaseVerdict(t)) {
        return {
          ok: false,
          reason: 'claim_live',
          message: `${t.ref} is still live-claimed by "${held && held.by}"; the sweep re-checked it under the lock and left it alone.`,
          ticket: t,
          claim: held,
        };
      }
      const releaseBlocker = claimReleaseBlocker(slug, t);
      if (releaseBlocker) {
        const newlyChangedPaths = releaseBlocker.newlyChangedPaths || releaseBlocker.paths || [];
        const preExistingPaths = releaseBlocker.preExistingPaths || [];
        const baselineDetail = releaseBlocker.baselineRecorded
          ? ` Pre-existing unchanged paths: ${preExistingPaths.join(', ') || 'none'}.`
          : ' Pre-existing paths could not be distinguished because no dirty baseline was recorded.';
        const changedDetail = ` Newly changed paths: ${newlyChangedPaths.join(', ') || 'none'}.`;
        return {
          ok: false,
          reason: releaseBlocker.kind,
          message: `${t.ref} claim release refused: ${releaseBlocker.reason}.${baselineDetail}${changedDetail}`,
          paths: newlyChangedPaths,
          preExistingPaths,
          newlyChangedPaths,
          ticket: t,
          claim: held,
        };
      }
    }
    const noOpRelease = liveClaim && hasNoOpReleaseProof(slug, t, by);
    const now = new Date().toISOString();
    const previousStatus = t.status;
    let comment = null;
    if (releaseComment) {
      if (!Array.isArray(t.comments)) t.comments = [];
      comment = createComment(releaseComment, now);
      t.comments.push(comment);
    }
    if (oracleRelease) {
      t.oracle = oracleMarker(dispatch, opts, now);
      writeOracleExperimentRound(slug, t);
    }
    const closesPendingSubmission = opts.status === 'done' && pendingSubmission(t);
    const lifecycleAlreadyTerminal = ['closed', 'released'].includes(t.lifecycleAttempt?.state);
    const releasedAttempt = !closesPendingSubmission && t.lifecycleAttempt && !lifecycleAlreadyTerminal
      ? transitionAttempt(t.lifecycleAttempt, 'release')
      : t.lifecycleAttempt;
    const releaseDiagnostic = releasedAttempt ? attemptDiagnostic(releasedAttempt) : null;
    if (releaseDiagnostic) {
      return {
        ok: false,
        reason: releaseDiagnostic.code,
        ticket: t,
        message: releaseDiagnostic.message,
      };
    }
    if (releasedAttempt) recordLifecycleAttempt(t, releasedAttempt);
    t.claim = null;
    if (noOpRelease && dispatch) dispatch.noOpRelease = { by, at: now, claimAt: held?.at || null };
    // Provenance for a claim taken away from its holder rather than handed back,
    // so a later closeout attempt can be refused with an actionable recovery.
    if (opts.claimRelease) {
      t.claimRelease = Object.assign({ by, at: now, source: opts.source || 'store' }, opts.claimRelease);
    } else if (forcedTakeover) {
      // `by` is the forcing identity and `takenFrom` the dispossessed holder, so
      // the record can never be mistaken for that holder releasing its own work.
      t.claimRelease = {
        by,
        at: now,
        source: opts.source || 'store',
        kind: 'forced',
        reason: forcedTakeoverEvidence,
        takenFrom: heldOwner,
        claimAt: held?.at || null,
        idleMs: Number.isFinite(forcedTakeoverIdleMs) ? forcedTakeoverIdleMs : null,
      };
    }
    const terminalOutcome = opts.status === 'done'
      ? 'done'
      : dispatch?.outcome === 'died' || opts.claimRelease?.kind === 'session_ended'
        ? 'died'
        : 'released';
    const release = opts.releaseKind ? {
      kind: String(opts.releaseKind),
      reason: String(opts.releaseReason || '').trim() || null,
      evidence: opts.releaseEvidence || null,
      source: opts.source || 'cli',
      at: now,
    } : null;
    if (release) t.release = release;
    if (dispatch) delete dispatch.failedClaimSurrender;
    if (!dispatch?.terminalAt || dispatch.outcome !== terminalOutcome) {
      setDispatchTerminal(t, terminalOutcome, opts.source || 'cli', {
        slug,
        failureShape: opts.failureShape || release?.kind || 'unknown',
        releaseKind: release?.kind,
        releaseReason: release?.reason,
        releaseEvidence: release?.evidence,
      });
    }
    t.dispatchNonce = null;
    t.dispatchExecutor = null;
    if (reopenedSubmission) t.submission = null;
    if (opts.status && !questionRelease && !detachToPark) t.status = coerceStatus(opts.status, t.status);
    else if (oracleRelease) t.status = 'awaiting-oracle';
    let parkFollowUp: any = null;
    if (questionRelease || detachToPark) {
      const detach = questionRelease ? 'question' : opts.claimRelease?.kind || (opts.parkDetach ? 'no_send_message' : 'abandoned');
      t.status = PARK_STATUS;
      applyPark(t, 'released', openParkQuestions, heldOwner || by, now, detach);
      // D5/U4: entering the park writes its one short park comment. A held park detaching to
      // released writes a stage note instead of the sweep's "released to todo" note, which the
      // sweep callers skip for a ticket that is still parked.
      parkFollowUp = { kind: 'park', states: openParkQuestions, detach, stage: previousStatus === PARK_STATUS ? 'detach' : 'enter' };
    } else if (t.park || previousStatus === PARK_STATUS) {
      // Leaving a park any other way closes the questions it was waiting on.
      clearPark(t);
    }
    if (!parkFollowUp && openParkQuestions.length && (t.status === 'todo' || t.status === 'done' || t.status === 'awaiting-oracle')) {
      parkFollowUp = { kind: 'withdraw', reason: t.status === 'awaiting-oracle' ? 'oracle' : 'ticket-closed', states: openParkQuestions, wasParked: previousStatus === PARK_STATUS };
    }
    if (t.status !== previousStatus) t.statusTransition = { from: previousStatus, to: t.status, at: now };
    if (t.status === 'todo' && (previousStatus !== 'todo' || (held && held.by))) {
      appendReworkEvent(t, 'released_to_todo', {
        at: now,
        source: opts.source || 'cli',
        by,
        fromStatus: previousStatus,
        toStatus: t.status,
      });
    }
    if (reopenedSubmission) {
      appendReworkEvent(t, 'submission_cleared', {
        at: now,
        source: opts.source || 'cli',
        by,
        fromStatus: previousStatus,
        toStatus: t.status,
      });
    }
    if (opts.workedBy) t.workedBy = opts.workedBy; // self-reported provenance stamp (done transition only)
    if (t.status === 'done') {
      t.completion = {
        key: [t.id, held && held.at ? held.at : now, by, 'done'].join(':'),
        by,
        state: 'done',
        claimAt: held && held.at ? held.at : null,
        at: now,
        commentId: null,
        ...(dispatch?.noOpRelease ? { purpose: 'no-op', noOp: dispatch.noOpRelease } : {}),
        ...(opts.completionProvenance || {}),
      };
      if (opts.completionComment) {
        if (!Array.isArray(t.comments)) t.comments = [];
        comment = createComment(opts.completionComment, now);
        t.comments.push(comment);
        t.completion.commentId = comment.id;
      }
    }
    // Completing a submitted ticket is the publish transaction consuming the
    // submission — stamp it integrated (kept as provenance) so the ticket
    // leaves the ready-for-integration queue the moment it goes done.
    if (closesPendingSubmission) {
      const assembledAttempt = t.lifecycleAttempt?.state === 'submitted' ? transitionAttempt(t.lifecycleAttempt, 'assemble') : t.lifecycleAttempt;
      const integratedAttempt = assembledAttempt?.state === 'assembled' ? transitionAttempt(assembledAttempt, 'integrate') : assembledAttempt;
      const closedAttempt = integratedAttempt?.state === 'integrated' ? transitionAttempt(integratedAttempt, 'close') : integratedAttempt;
      const lifecycleDiagnostic = closedAttempt ? attemptDiagnostic(closedAttempt) : null;
      if (lifecycleDiagnostic) return { ok: false, reason: lifecycleDiagnostic.code, ticket: t, message: lifecycleDiagnostic.message };
      if (closedAttempt) recordLifecycleAttempt(t, closedAttempt);
      const integratedAt = new Date().toISOString();
      const recordedDelivery = opts.recordedDelivery;
      t.submission = Object.assign({}, t.submission, {
        integratedAt,
        ...(recordedDelivery ? {
          integration: Object.assign({
            outcome: 'verified',
            mode: 'recorded',
            pinnedCommit: t.submission.commit,
            resultingHead: recordedDelivery.commit,
            targetBranch: recordedDelivery.target.branch,
            targetRef: recordedDelivery.target.upstream,
            deliveredAt: integratedAt,
            verifiedAt: integratedAt,
            evidence: recordedDelivery.evidence,
          }, recordedDelivery.integration || {}),
        } : {}),
      });
    }
    if (dispatch) stampDispatchEvent(t, opts.source || 'cli', now);
    else {
      t.lastEventType = 'status';
      t.lastEventSource = opts.source ? String(opts.source) : 'cli';
      t.updatedAt = now;
    }
    putTicket(slug, t);
    // Drop this claim from the session registry — it's no longer outstanding, so a
    // later reconcile of the same session won't try to touch it (keyed on the
    // ticket, so a blank `by` on the done doesn't matter). No-op without a session id.
    if (opts.sessionId) unregisterClaim(opts.sessionId, slug, t.id);
    queueEventNotification(slug, t, t.lastEventType, t.lastEventSource);
    if (comment) queueEventNotification(slug, t, 'comment', comment.source, { commentBody: comment.body });
    return {
      ok: true,
      ticket: t,
      comment,
      ...(parkFollowUp ? { parkFollowUp } : {}),
      ...(reopenedSubmission ? { clearedSubmission: reopenedSubmission } : {}),
      ...(opts.completionComment && opts.completionComment.advisory ? { advisory: opts.completionComment.advisory } : {}),
    };
  });
  return finishParkFollowUp(slug, result, opts.source || 'cli');
}

// The question log has its own lock, so park bookkeeping that writes it runs after the ticket
// lock is released and the two locks never nest. The ticket record is already authoritative;
// a failed log write leaves an open question the next park or unpark retries.
function finishParkFollowUp(slug?: any, result?: any, source?: any) {
  const followUp = result && result.ok ? result.parkFollowUp : null;
  if (!followUp) return result;
  delete result.parkFollowUp;
  const ticket = result.ticket;
  if (followUp.kind === 'withdraw') {
    try {
      questionLog.withdrawQuestion(questionLog.questionLogDir(String(slug)), { ref: ticket.ref, reason: followUp.reason });
    } catch (_error: unknown) {
      // Best effort: the ticket left the park, and the next fold still shows the question open.
    }
    if (!followUp.wasParked) return result;
    addComment(slug, ticket.id, { by: 'sidequest', kind: 'comment', source, body: unparkCommentBody(ticket.ref, ticket.status, followUp.states, `The ${followUp.states.length === 1 ? 'question was' : 'questions were'} withdrawn (${followUp.reason}).`) });
    return result;
  }
  const why = followUp.detach === 'question'
    ? 'The executor released with kind "question".'
    : followUp.stage === 'detach'
      ? `The held claim detached (${followUp.detach}); the ticket stays parked and the claim is gone.`
      : `Detached: ${followUp.detach}.`;
  addComment(slug, ticket.id, { by: 'sidequest', kind: 'comment', source, body: parkCommentBody(ticket.ref, ticket.park?.mode || 'released', followUp.states, why) });
  return result;
}

// ticket.park = {mode, qids, parkedAt, by} (story contract U1). `held` keeps the claim and the
// worktree; `released` has given the claim up. `parkedAt` is when the ticket entered the park, so
// a held park detaching to released keeps it, and the question age still counts from the start.
function applyPark(t?: any, mode?: any, states?: any[], by?: any, at?: any, detach?: any) {
  const prior = t.park && typeof t.park === 'object' ? t.park : null;
  t.park = {
    mode,
    qids: (states || []).map((state: any) => state?.qid).filter(Boolean),
    parkedAt: prior?.parkedAt || at,
    by: prior?.by || by || null,
    ...(mode === 'released' ? { releasedAt: at, ...(detach ? { detach } : {}) } : {}),
  };
  return t.park;
}

function clearPark(t?: any) {
  if (t && Object.prototype.hasOwnProperty.call(t, 'park')) delete t.park;
}

function pushParkComment(t?: any, body?: any, at?: any) {
  if (!Array.isArray(t.comments)) t.comments = [];
  t.comments.push(createComment({ by: 'sidequest', kind: 'comment', source: 'sidequest', body }, at));
}

// Held to doing: the holder made a board call on its own held park, so it is working again. It
// runs inside the holder's ticket lock (touchClaimActivity), so it mutates the ticket in place.
// The questions stay open in the log; answering them is the answer path's job, not this one.
function resumeHeldPark(t?: any, by?: any, at?: any) {
  if (!t || t.status !== PARK_STATUS || t.park?.mode !== 'held') return false;
  const now = at || new Date().toISOString();
  // The hook has no board slug, so the comment names the park's recorded qids, not a log fold.
  const states = (t.park.qids || []).map((qid: any) => ({ qid }));
  clearPark(t);
  t.status = 'doing';
  t.statusTransition = { from: PARK_STATUS, to: 'doing', at: now };
  pushParkComment(t, unparkCommentBody(t.ref, 'doing', states, `${by} resumed work on its held claim.`), now);
  return true;
}

// Held park at turn end (U1): a live claim whose executor asked an open blocking question this
// claim and recorded the SendMessage, then ended its turn, parks held. Runs inside
// markDispatchStopped's ticket lock. Returns 'held' when it parked, or 'detach' when the claim
// asked an open blocking question but never recorded the SendMessage: nobody can resume that agent,
// so the caller detaches it to a released park through detachUnsentPark, outside this lock.
function parkHeldOnTurnEnd(slug?: any, t?: any, at?: any) {
  if (!t || t.status !== 'doing' || !t.claim || !t.claim.by) return false;
  const all = parkQuestionStates(slug, t.ref);
  const states = heldParkQuestions(all, t.claim);
  if (!states.length) return heldParkQuestions(all, t.claim, { requireSent: false }).length ? 'detach' : false;
  const now = at || new Date().toISOString();
  t.status = PARK_STATUS;
  applyPark(t, 'held', states, t.claim.by, now);
  t.statusTransition = { from: 'doing', to: PARK_STATUS, at: now };
  pushParkComment(t, parkCommentBody(t.ref, 'held', states, `${t.claim.by} ended its turn after asking; it keeps its claim and worktree.`), now);
  return 'held';
}

// Missing SendMessage (U1): the turn ended on an asked-but-unsent question. Release the claim
// into a released park; the expected claim guards against a fresh claim landing in between.
function detachUnsentPark(slug?: any, idOrRef?: any, expectedClaim?: any) {
  if (!expectedClaim || !expectedClaim.by) return { ok: false, reason: 'not_claimed' };
  return releaseTicket(slug, idOrRef, expectedClaim.by, { status: 'todo', parkDetach: true, expectedClaim, source: 'subagent-stop' });
}

// The answer path (Q4) calls this after it records an answer or withdrawal. While any blocking
// question is still open the park stays. Otherwise held goes to doing (the holder resumes in its
// own worktree) and released goes to todo (the next dispatch carries the decisions packet).
function unparkTicket(slug?: any, idOrRef?: any, opts: any = {}) {
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id);
    if (!t) return { ok: false, reason: 'not_found' };
    if (t.status !== PARK_STATUS) return { ok: true, ticket: t, unparked: false, reason: 'not_parked' };
    const states = parkQuestionStates(slug, t.ref, { includeRecent: true });
    const open = openBlockingQuestions(states);
    if (open.length) return { ok: true, ticket: t, unparked: false, reason: 'questions_open', open: open.map((state: any) => state.qid) };
    const now = new Date().toISOString();
    const toStatus = t.park?.mode === 'held' && t.claim && t.claim.by ? 'doing' : 'todo';
    const closed = states.filter((state: any) => (t.park?.qids || []).includes(state.qid));
    clearPark(t);
    t.status = toStatus;
    t.statusTransition = { from: PARK_STATUS, to: toStatus, at: now };
    pushParkComment(t, unparkCommentBody(t.ref, toStatus, closed, opts.detail), now);
    t.lastEventType = 'status';
    t.lastEventSource = opts.source || 'sidequest';
    t.updatedAt = now;
    putTicket(slug, t);
    queueEventNotification(slug, t, t.lastEventType, t.lastEventSource);
    return { ok: true, ticket: t, unparked: true, status: toStatus };
  });
}

function releaseTerminalClaim(slug?: any, idOrRef?: any, expectedClaim?: any, source?: any) {
  const ticket = getTicket(slug, idOrRef);
  if (!ticket?.claim?.by || ticket.claim.by !== expectedClaim?.by || ticket.claim.at !== expectedClaim?.at) {
    return { ok: false, reason: 'claim_changed', ticket: ticket || null };
  }
  const verdict = claimReleaseVerdict(ticket);
  if (!verdict || verdict.kind !== 'observed_stop') return { ok: false, reason: 'claim_live', ticket };
  const released = releaseTicket(slug, ticket.id, expectedClaim.by, {
    status: 'todo',
    source,
    expectedClaim,
    requireReleaseVerdict: true,
    claimRelease: { kind: verdict.kind, reason: verdict.reason, idleMs: Number.isFinite(verdict.idleMs) ? verdict.idleMs : null },
  });
  // A detached park is not back in the pool; its park comment already says so (US-8).
  if (released.ok && released.ticket?.status !== PARK_STATUS) {
    addComment(slug, ticket.id, {
      by: 'sidequest',
      kind: 'comment',
      source,
      body: claimReleaseNote(ticket, verdict),
    });
  }
  return released;
}

// Build the provenance stamp recorded when a ticket is completed — which model
// tier (or the Codex model that actually backed it) and reasoning effort worked
// it, plus who and when. Returns null when no model is supplied. A supplied model
// must be a VALID_MODELS tier OR a discovered catalog slug (a Codex-backed tier
// records the real model that ran); effort, if present, a VALID_EFFORTS level
// (null/omitted allowed — haiku has no effort). Anything else throws.
function makeWorkedBy(input?: any) {
  if (!input) return null;
  const rawModel = input.model;
  if (rawModel == null || String(rawModel).trim() === '') return null;
  const model = normalizeReportedModel(rawModel) || (input.allowUnavailable ? String(rawModel).trim().toLowerCase() : null);
  if (!model || (!input.allowUnavailable && !availableRoute(model))) {
    throw new Error(`invalid model "${rawModel}" — expected an available Claude runtime or discovered Codex model`);
  }
  let effort = null;
  const rawEffort = input.effort;
  if (rawEffort != null && String(rawEffort).trim() !== '') {
    const e = String(rawEffort).trim().toLowerCase();
    if (VALID_EFFORTS.indexOf(e) === -1) {
      throw new Error(`invalid effort "${rawEffort}" — expected one of: ${VALID_EFFORTS.join(', ')} (or omit for none)`);
    }
    effort = e;
  }
  const by = input.by != null && String(input.by).trim() ? String(input.by).trim() : null;
  const at = input.at && Number.isFinite(Date.parse(input.at)) ? new Date(input.at).toISOString() : new Date().toISOString();
  return { model, effort, by, at };
}

type WorkingTreeDeliveryCandidate = Readonly<{
  candidate: Readonly<{ source: 'working-tree'; value: string }>;
  changedPaths: readonly string[];
}>;
type WorkingTreeDeliveryCloseout =
  | Readonly<{ ok: true; candidate: WorkingTreeDeliveryCandidate['candidate']; changedPaths: WorkingTreeDeliveryCandidate['changedPaths'] }>
  | Readonly<{ ok: false; reason: string; message: string; unscopedPaths?: readonly string[] }>;

function workingTreeDeliveryCandidate(slug?: any, ticket?: any): WorkingTreeDeliveryCandidate | null {
  const dispatch = dispatchState(ticket);
  const declaredFiles = Array.isArray(dispatch?.declaredFiles) ? dispatch.declaredFiles : [];
  const baselineRecorded = Array.isArray(dispatch?.workingTreeDirtyBaseline);
  if (dispatch?.workingTreeDelivery !== true || !declaredFiles.length) return null;
  const baselineEntries = baselineRecorded ? dispatch.workingTreeDirtyBaseline : [];
  const baseline = new Map(baselineEntries.map((entry: any) => [dirtyPathKey(entry.path), entry]));
  const current = artifactWorkingState(slug, { allowLarge: !baselineRecorded });
  const currentByPath = new Map(current.map((entry: any) => [dirtyPathKey(entry.path), entry]));
  const changed = new Map<string, string>();
  for (const entry of baselineEntries) {
    if (!commitScope.isInScope(entry.path, declaredFiles)) continue;
    const currentEntry: any = currentByPath.get(dirtyPathKey(entry.path));
    if (!currentEntry || currentEntry.identity !== entry.identity) changed.set(entry.path, currentEntry?.identity || 'missing');
  }
  for (const entry of current) {
    if (commitScope.isInScope(entry.path, declaredFiles) && (!baselineRecorded || !baseline.has(dirtyPathKey(entry.path)))) changed.set(entry.path, entry.identity);
  }
  const paths = Array.from(changed.keys()).sort();
  return {
    candidate: {
      source: 'working-tree',
      value: crypto.createHash('sha256').update(JSON.stringify(paths.map((path) => [path, changed.get(path)]))).digest('hex'),
    },
    changedPaths: paths,
  };
}

function workingTreeDeliveryCloseout(slug?: any, ticket?: any, completionDelta?: any): WorkingTreeDeliveryCloseout {
  const dispatch = dispatchState(ticket);
  const candidate = workingTreeDeliveryCandidate(slug, ticket);
  if (!candidate) return { ok: false, reason: 'working_tree_delivery_unavailable', message: `${ticket.ref} cannot inspect its pinned working-tree deliverable. Release it and dispatch again.` };
  const declaredFiles = dispatch.declaredFiles;
  const baselineRecorded = Array.isArray(dispatch.workingTreeDirtyBaseline);
  const baselineEntries = baselineRecorded ? dispatch.workingTreeDirtyBaseline : [];
  const baseline = new Map(baselineEntries.map((entry: any) => [dirtyPathKey(entry.path), entry]));
  const current = artifactWorkingState(slug, { allowLarge: !baselineRecorded });
  const currentByPath = new Map(current.map((entry: any) => [dirtyPathKey(entry.path), entry]));
  const outside = new Set<string>();
  for (const entry of baselineEntries) {
    if (commitScope.isInScope(entry.path, declaredFiles)) continue;
    const currentEntry: any = currentByPath.get(dirtyPathKey(entry.path));
    if (!currentEntry || currentEntry.identity !== entry.identity) outside.add(entry.path);
  }
  for (const entry of current) {
    if ((!baselineRecorded || !baseline.has(dirtyPathKey(entry.path))) && !commitScope.isInScope(entry.path, declaredFiles)) outside.add(entry.path);
  }
  if (outside.size) return { ok: false, reason: 'working_tree_scope_violation', message: `${ticket.ref} changed paths outside its working-tree deliverable: ${Array.from(outside).sort().join(', ')}. Revert them or release the ticket.`, unscopedPaths: Array.from(outside).sort() };
  const committed = Array.isArray(completionDelta?.committed)
    ? completionDelta.committed.filter((file: string) => commitScope.isInScope(file, declaredFiles))
    : [];
  if (committed.length) return { ok: false, reason: 'working_tree_commit_forbidden', message: `${ticket.ref} declares a working-tree deliverable, but committed declared paths: ${committed.join(', ')}. Restore the shared checkout to the uncommitted deliverable before closing.` };
  if (!candidate.changedPaths.length) return { ok: false, reason: 'working_tree_delivery_empty', message: `${ticket.ref} has no changed declared paths to record as a working-tree deliverable.` };
  return { ok: true, ...candidate };
}

function externalDeliverableCloseout(slug?: any, ticket?: any) {
  if (ticket?.externalDeliverable !== true) {
    return {
      ok: false,
      reason: 'external_deliverable_not_declared',
      message: `${ticket.ref} has routed repository write scope. A clean scope can close with done only when the ticket explicitly sets externalDeliverable:true. The orchestrator can set externalDeliverable:true through update during this claim, then this executor can rerun the pinned verify-capture wrapper and done.`,
    };
  }
  const workspace = dispatchWorkspace(slug, ticket);
  if (!workspace) return { ok: false, reason: 'external_deliverable_worktree_unavailable', message: `${ticket.ref} cannot inspect this dispatch worktree, so it cannot record an external-deliverable completion.` };
  const scope = completionScope(slug, ticket);
  const pending = commitScope.scopedWorkPending(workspace.root, scope, { base: workspace.base });
  if (!pending.ok) return { ok: false, reason: 'external_deliverable_scope_unavailable', message: `Could not inspect the declared scope in ${workspace.root}: ${pending.message || pending.reason}.` };
  if (pending.pending) {
    const changes = [
      pending.working.length ? `uncommitted ${pending.working.join(', ')}` : null,
      pending.committed.length ? `committed but not submitted ${pending.committed.join(', ')}` : null,
    ].filter(Boolean).join('; ');
    return { ok: false, reason: 'external_deliverable_scope_dirty', message: `${ticket.ref} has declared repository changes (${changes}); commit and submit them instead of closing as an external-deliverable completion.` };
  }
  let revision: string;
  try {
    revision = String(execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: workspace.root,
      encoding: 'utf8',
      windowsHide: true,
      stdio: 'pipe',
    })).trim().toLowerCase();
  } catch (error: any) {
    return { ok: false, reason: 'external_deliverable_revision_unavailable', message: `${ticket.ref} cannot read the current revision for its external-deliverable verification capture: ${String(error?.message || error).trim()}` };
  }
  if (!revision) return { ok: false, reason: 'external_deliverable_revision_unavailable', message: `${ticket.ref} cannot read the current revision for its external-deliverable verification capture.` };
  const candidate = { source: 'git', value: revision };
  const verification = workingTreeVerification(ticket, candidate);
  if (!verification.ok) return verification;
  const capture = Array.isArray(ticket.verificationCaptures)
    ? ticket.verificationCaptures.find((entry: any) => entry?.status === 'passed'
      && entry?.candidate?.source === candidate.source
      && entry?.candidate?.value === candidate.value
      && entry?.command === verification.verification.command
      && entry?.dispatchNonce === ticket.dispatchNonce)
    : null;
  return { ok: true, worktree: workspace.root, candidate, verification: verification.verification, capture: capture || null };
}

// Complete a ticket: mark it done and clear its claim. An optional { model,
// effort } (from `done --model … --effort …`) is recorded as a workedBy
// provenance stamp; invalid values throw before anything is written.
function completeTicket(slug?: any, idOrRef?: any, by?: any, opts?: any) {
  opts = opts || {};
  const ticket = getTicket(slug, idOrRef);
  const dispatched = resolvedDispatchRoute(ticket);
  const omittedProvenance = (opts.model == null || String(opts.model).trim() === '')
    && (opts.effort == null || String(opts.effort).trim() === '');
  const workedBy = makeWorkedBy({
    model: omittedProvenance && dispatched ? dispatched.model : opts.model,
    effort: omittedProvenance && dispatched ? dispatched.effort : opts.effort,
    by,
    allowUnavailable: Boolean(ticket && opts.model != null && normalizeRouteModel(opts.model) === normalizeRouteModel(ticket.model)),
  });
  let completionComment = null;
  if (opts.body != null && String(opts.body).trim()) {
    completionComment = prepareComment({ by, body: opts.body, kind: 'comment', source: opts.source || 'cli' });
    if (!completionComment.ok) {
      throw new Error(`completion comment ${completionComment.reason}`);
    }
  }
  return releaseTicket(slug, idOrRef, by, Object.assign({}, opts, {
    status: 'done',
    workedBy,
    completionComment,
  }));
}

function recordedReviewPass(ticket?: any) {
  return Array.isArray(ticket?.comments) && ticket.comments.some((comment?: any) => /^\s*reviewed-by\s*:\s*\S/i.test(String(comment?.body || '')));
}

function linkedReviewPass(slug?: any, ticket?: any) {
  if (!ticket) return false;
  return listTickets(slug).some((candidate?: any) => (candidate.category === 'review-audit' || candidate.category?.id === 'review-audit' || candidate.categoryId === 'review-audit')
    && candidate.status === 'done'
    && Array.isArray(candidate.links)
    && candidate.links.some((link?: any) => String(link?.ref || '').toUpperCase() === String(ticket.ref || '').toUpperCase()));
}

const HIGH_STAKES_REVIEW_WARNING = 'high-stakes ticket integrated without a recorded review pass. Record one with a comment starting reviewed-by: <ref>, or link a completed review-audit ticket.';
const DELIVERY_COMMIT_RE = /^[0-9a-f]{7,64}$/i;

const RELEASE_FRAGMENT_PATH_RE = /^\.release\/unreleased\/[^/]+\.md$/;

// Release fragments are a per-repository convention, not a property of every marketplace
// (SQ-278). A repo that releases through Release Please or conventional commits ships plugins
// from a marketplace.json too, but has no `.release/` directory and would never read a
// fragment, so demanding one there blocks submit on a file the repo cannot use. The `.release/`
// directory at the repository root is the opt-in marker; keep it tracked (a README is enough)
// so a release cut that consumes every fragment does not drop the convention with them.
function repoUsesReleaseFragments(repo: string) {
  try {
    return fs.statSync(path.join(repo, '.release')).isDirectory();
  } catch (_: any) {
    return false;
  }
}

function shippedPluginsWithoutReleaseFragment(repoPath?: any, ref?: any, changedPaths?: any, fragmentExists?: any, anyRefSatisfies?: any) {
  const repo = String(repoPath || '').trim();
  if (!repo) return null;
  if (!repoUsesReleaseFragments(repo)) return null;
  const marketplacePath = path.join(repo, '.claude-plugin', 'marketplace.json');
  if (!fs.existsSync(marketplacePath)) return null;
  const manifest = JSON.parse(fs.readFileSync(marketplacePath, 'utf8'));
  const plugins = Array.isArray(manifest?.plugins) ? manifest.plugins : [];
  const changed = Array.isArray(changedPaths) ? changedPaths : [];
  const shipped = plugins.flatMap((plugin: any) => {
    const name = String(plugin?.name || '').trim();
    const source = String(plugin?.source || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return name && source && !source.startsWith('../') && changed.some((changedPath: any) => changedPath === source || changedPath.startsWith(`${source}/`))
      ? [{ name, source }]
      : [];
  });
  if (!shipped.length) return null;
  const fragmentPath = `.release/unreleased/${ref}.md`;
  // A delivery close accepts a fragment filed under ANY ref in the delivered range, not only the
  // closing ticket's own ref (SQ-354). A ticket whose fix was delivered incidentally by a sibling
  // ticket's commit is already announced by that sibling's fragment, and writing a second fragment
  // under the closing ref would double-announce one change in the changelog. Submit keeps the
  // own-ref requirement: there the closing ticket IS the author of its candidate.
  const satisfying = anyRefSatisfies === true
    ? changed.filter((changedPath: any) => RELEASE_FRAGMENT_PATH_RE.test(String(changedPath)))
    : changed.filter((changedPath: any) => changedPath === fragmentPath);
  return satisfying.some((candidate: any) => fragmentExists(String(candidate)))
    ? null
    : { fragmentPath, plugins: shipped };
}

function missingReleaseFragment(repoPath?: any, ref?: any, changedPaths?: any) {
  const repo = String(repoPath || '').trim();
  return shippedPluginsWithoutReleaseFragment(repo, ref, changedPaths, (fragmentPath: string) => fs.existsSync(path.join(repo, fragmentPath)));
}

function missingDeliveredReleaseFragment(repoPath?: any, ref?: any, changedPaths?: any) {
  return shippedPluginsWithoutReleaseFragment(repoPath, ref, changedPaths, () => true, true);
}

// A delivery commit already published under a release tag has its changelog entry written and
// immutable, so there is nothing a fragment could contribute and demanding one would only
// double-announce a released change (SQ-354). Every tag in a release-managed repo marks a cut, so
// containment by any tag is the signal; an unreleased delivery commit still faces the gate.
function commitPublishedUnderReleaseTag(repoPath?: any, commit?: any) {
  const repo = String(repoPath || '').trim();
  const sha = String(commit || '').trim();
  if (!repo || !sha) return false;
  try {
    return execFileSync('git', ['tag', '--contains', sha], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
      stdio: 'pipe',
    }).split('\n').some((line: string) => line.trim());
  } catch (_: any) {
    return false;
  }
}

function missingReleaseFragmentMessage(ref?: any, fragmentPath?: any, plugins?: any) {
  return `submit: refused ${ref}; submitted range changes shipped plugin paths (${plugins.map((plugin: any) => plugin.source).join(', ')}) but does not include ${fragmentPath}. This repository keeps release fragments (it has a .release/ directory), so every shipped plugin change carries one. Write the fragment, then commit it, then submit again. Next time write it BEFORE your first commit so it rides along:\n---\nref: ${ref}\ntitle: <short user-facing title>\nbump: patch\nplugins:\n${plugins.map((plugin: any) => `  - ${plugin.name}`).join('\n')}\n---\n\nDescribe the user-facing change.`;
}

// Only reachable when a dispatch exists and recording still failed. A directly-claimed ticket has no
// dispatch and therefore no baseline for the commit to drift from, so warning there would predict a
// refusal that cannot happen (SQ-2182).
function unrecordedSanctionedCommitWarning(reason?: any) {
  return `this commit was not recorded as sanctioned (${reason}), so further writes in this worktree may be refused until redispatch`;
}

function commitReachedRef(repo: string, commit: string, ref: string) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', commit, ref], {
      cwd: repo,
      windowsHide: true,
      stdio: 'pipe',
    });
    return true;
  } catch (_: any) {
    return false;
  }
}

// SQ-383: a frozen dispatch target whose branch the forge deleted falls back to the board target
// (configLayer.resolveFrozenIntegrationTarget), so closing a merged PR's tickets does not die on it.
function ticketIntegrationTarget(slug?: any, ticket?: any) {
  return configLayer.resolveFrozenIntegrationTarget(slug, ticket?.dispatch?.integrationTarget || undefined);
}

function recordedDelivery(slug?: any, ticket?: any, commit?: any, evidence?: any) {
  const requestedCommit = String(commit || '').trim();
  const recordedEvidence = String(evidence || '').trim();
  if (!DELIVERY_COMMIT_RE.test(requestedCommit)) {
    return { ok: false, reason: 'delivery_commit_required', message: 'A hand-delivered closure requires the full or abbreviated Git commit that reached the integration branch.' };
  }
  if (!recordedEvidence) return { ok: false, reason: 'evidence_required' };
  const repo = readMeta(slug)?.path;
  if (!repo) return { ok: false, reason: 'project_unavailable' };
  let target: any;
  try {
    target = ticketIntegrationTarget(slug, ticket);
    const deliveredCommit = execFileSync('git', ['rev-parse', '--verify', `${requestedCommit}^{commit}`], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
      stdio: 'pipe',
    }).trim();
    const localBranchRef = `refs/heads/${target.branch}`;
    let localBranchCommit = '';
    try {
      localBranchCommit = execFileSync('git', ['rev-parse', '--verify', `${localBranchRef}^{commit}`], {
        cwd: repo,
        encoding: 'utf8',
        windowsHide: true,
        stdio: 'pipe',
      }).trim();
    } catch (_: any) {
      localBranchCommit = '';
    }
    const localRevision = localBranchCommit ? sourceRevision({
      source: `git:${target.branch}`,
      value: localBranchCommit,
      observedAt: new Date().toISOString(),
    }) : null;
    // SQ-2434: a delivery on the local integration line is recorded even before it is pushed.
    if (localRevision && commitReachedRef(repo, deliveredCommit, localRevision.value)) {
      const upstream = target.mode === 'remote'
        ? { ref: target.upstream, reachable: commitReachedRef(repo, deliveredCommit, target.upstream) }
        : null;
      return { ok: true, commit: deliveredCommit, target, integrationRevision: localRevision, upstream, evidence: recordedEvidence };
    }
    const localMiss = localRevision
      ? `${deliveredCommit} is not reachable from ${localBranchRef}`
      : `${localBranchRef} does not exist in this checkout`;
    // SQ-464: a stale or absent local branch says nothing about a delivery the forge already
    // landed. On a remote-mode target the remote's live advertisement is the landedness authority
    // (landed-authority.ts), exactly as recordDeliveredSubmission uses it; local refs/remotes is
    // never consulted, and an unreachable remote refuses rather than guessing.
    const landedRemote = landedRemoteFromTarget(target);
    if (!landedRemote) throw new Error(localMiss);
    const proof = proveLandedOnRemote({ repo, remote: landedRemote.remote, branch: landedRemote.branch, commit: deliveredCommit });
    if (!proof.ok) {
      throw new Error(`${localMiss}, and remote ${proof.remote} could not be contacted to read the live refs/heads/${proof.branch} tip (${proof.detail})`);
    }
    if (!proof.landed || !proof.tip) {
      const where = proof.tip ? `the live ${proof.remote}/${proof.branch} tip ${proof.tip}` : `remote ${proof.remote}, which advertises no refs/heads/${proof.branch}`;
      throw new Error(`${localMiss}, nor from ${where}`);
    }
    const integrationRevision = sourceRevision({ source: proof.source, value: proof.tip, observedAt: proof.observedAt });
    if (!integrationRevision) throw new Error('could not record the live remote integration revision');
    return {
      ok: true,
      commit: deliveredCommit,
      target,
      integrationRevision,
      upstream: { ref: target.upstream, reachable: true },
      evidence: recordedEvidence,
    };
  } catch (error: any) {
    return {
      ok: false,
      reason: 'delivery_not_reachable',
      message: `The recorded delivery commit is not reachable from this ticket's recorded local integration branch: ${String(error?.message || error).trim()}. A prepared ticket keeps its integration target when the board target or checkout later changes; do not merge it into another branch solely to satisfy closure. For a submitted reset or working-tree delivery, record the pinned candidate with deliveryMethod reset, working-tree, or manual after its content is present in the recorded integration working tree.`,
    };
  }
}

// SQ-464: work asserted landed is refused against one specific target, so the refusal names it and
// says how to repoint the board before it ever mentions abandonment.
function integrationTargetHint(target?: any) {
  const checked = String(target?.upstream || target?.branch || '').trim();
  if (!checked) return '';
  const frozen = target?.frozenTarget?.upstream || target?.frozenTarget?.branch;
  const replaced = frozen && frozen !== checked ? ` in place of the frozen target ${frozen}` : '';
  return ` The board checked ${checked}${replaced}. If the work landed on another branch (the remote default branch after a PR branch was merged and deleted, for example), point the board at it with \`sidequest board-config --integration-branch <branch>\` (MCP board_config \`integrationBranch\`) and close again.`;
}

function pendingSubmissionDeliveryRefusal(ticket?: any, result?: any, target?: any) {
  // SQ-468: as in the grooming route, a tip_mismatch is repaired at the ref, not by these moves.
  if (result?.reason === 'tip_mismatch') return result;
  return Object.assign({}, result, {
    message: `${String(result?.message || `${ticket.ref} submission could not be recorded as delivered.`)}${integrationTargetHint(target)} To discard this pending candidate instead, once no landing on the target carries its work, use groomClose with \`abandonSubmission: true\`; the board records it as abandoned.`,
  });
}

function clearUnclaimedDispatch(slug?: any, idOrRef?: any, opts?: any) {
  const by = String(opts?.by || '').trim();
  const agentId = String(opts?.agentId || '').trim();
  const agentName = String(opts?.agentName || '').trim();
  const evidence = String(opts?.evidence || '').trim();
  if (!by) return { ok: false, reason: 'identity_required' };
  if (!evidence) return { ok: false, reason: 'death_evidence_required', message: 'Clearing an unclaimed dispatch requires recorded terminal-agent evidence.' };
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    const state = dispatchState(ticket);
    if (!ticket || !state || !ticket.dispatchNonce || state.terminalAt) {
      const outcome = String(state?.outcome || 'unknown').trim() || 'unknown';
      const pendingSubmissionGuidance = pendingSubmission(ticket)
        ? ` This ticket has a pending submission: use groomClose with deliveryCommit when the delivered commit preserves the candidate, with landingCommits (or deliveryMethod "attested" and landingCommits) when its work landed on the target by rebase, fold, or later edits, or with abandonSubmission: true when it never landed.`
        : '';
      return {
        ok: false,
        reason: 'no_unclaimed_dispatch',
        ticket,
        message: `${ticket?.ref || String(idOrRef)} has a terminal dispatch with observed outcome "${outcome}". recoveryEvidence does not apply to a terminal dispatch.${pendingSubmissionGuidance}`,
      };
    }
    if (ticket.claim?.by) return { ok: false, reason: 'claimed', ticket, claim: ticket.claim };
    if (agentId && String(state.agentId || '') !== agentId) return { ok: false, reason: 'dispatch_identity_mismatch', ticket };
    if (agentName && String(state.agentName || '') !== agentName) return { ok: false, reason: 'dispatch_identity_mismatch', ticket };
    const now = new Date().toISOString();
    setDispatchTerminal(ticket, 'failed', 'control-plane-death-recovery', {
      failureShape: 'observed_terminal_agent',
      deathEvidence: { by, agentId: agentId || state.agentId || null, agentName: agentName || state.agentName || null, evidence },
    });
    ticket.dispatchNonce = null;
    ticket.dispatchExecutor = null;
    const previousStatus = ticket.status;
    if (!pendingSubmission(ticket)) ticket.status = 'todo';
    if (ticket.status !== previousStatus) ticket.statusTransition = { from: previousStatus, to: ticket.status, at: now };
    stampDispatchEvent(ticket, 'control-plane-death-recovery', now);
    putTicket(slug, ticket);
    queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
    return { ok: true, ticket };
  });
}

function unconsumedPreparedDispatch(ticket?: any, state?: any) {
  return Boolean(
    ticket
    && state
    && state.outcome === 'prepared'
    && !state.terminalAt
    && !state.launchedAt
    && !state.boundAt
    && !state.claimedAt
    && !state.agentId
    && !(ticket.claim && ticket.claim.by)
    && !ticket.checkpoint
    && !pendingSubmission(ticket)
    && ticket.dispatchNonce,
  );
}

function abandonUnconsumedPreparedDispatchForGrooming(slug?: any, idOrRef?: any) {
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    if (!ticket) return { ok: false, reason: 'not_found' };
    const state = dispatchState(ticket);
    if (!unconsumedPreparedDispatch(ticket, state)) return { ok: true, ticket, abandoned: false };
    setDispatchTerminal(ticket, 'abandoned', 'control-plane-grooming-prepared-abandonment', {
      slug,
      failureShape: 'unconsumed_prepared_dispatch_abandoned',
    });
    ticket.dispatchNonce = null;
    ticket.dispatchExecutor = null;
    stampDispatchEvent(ticket, 'control-plane-grooming-prepared-abandonment');
    putTicket(slug, ticket);
    return { ok: true, ticket, abandoned: true };
  });
}

// PR delivery (US-3): a wave reconciled as merged records its merge commit on
// every participant's integration. The integration close carries it as the
// completion's delivery, so audit release detection reads the merge commit.
function prMergeDelivery(ticket: any) {
  const integration = ticket?.submission?.integration;
  if (integration?.mode !== 'pr' || !integration.deliveryCommit || !integration.pr?.mergeCommit) return null;
  return {
    commit: integration.deliveryCommit,
    targetBranch: integration.targetBranch,
    targetRef: integration.targetUpstream,
    integrationRevision: { source: 'git', value: integration.resultingHead || integration.deliveryCommit },
    evidence: integration.evidence || integration.pr.url,
    pr: { number: integration.pr.number, url: integration.pr.url },
  };
}

function completeTicketAsControlPlane(slug?: any, idOrRef?: any, opts?: any) {
  opts = opts || {};
  const purpose = String(opts.purpose || '').trim();
  if (!['grooming', 'integration', 'delivery'].includes(purpose)) {
    throw new Error('control-plane completion requires purpose "grooming", "integration", or "delivery".');
  }
  let ticket = getTicket(slug, idOrRef);
  if (!ticket) return { ok: false, reason: 'not_found' };
  if (purpose === 'grooming') {
    const abandoned = abandonUnconsumedPreparedDispatchForGrooming(slug, ticket.id);
    if (!abandoned.ok) return abandoned;
    ticket = abandoned.ticket;
  }
  const state = dispatchState(ticket);
  if (purpose === 'grooming') {
    if ((ticket.claim && ticket.claim.by && !claimReclaimable(ticket)) || ticket.dispatchNonce || (state && !state.terminalAt)) {
      const holder = ticket.claim && ticket.claim.by ? String(ticket.claim.by) : '<claim holder>';
      return {
        ok: false,
        reason: 'active_dispatch',
        message: `${ticket.ref} still has a live claim or an open dispatch, so grooming cannot close it. Release it first, then re-run this closure with the same evidence. Releasing does not discard work already committed. If ${holder} is still working, ask it to release. ${forcedClaimReleaseGuidance(ticket.ref, holder)}`,
        ticket,
      };
    }
  }
  if (purpose === 'delivery') {
    if (ticket.claim?.by || ticket.dispatchNonce || (state && !state.terminalAt)) {
      return {
        ok: false,
        reason: 'active_dispatch',
        message: `${ticket.ref} still has a live claim or an open dispatch, so hand delivery cannot close it. Release it first, then re-run this closure with the same evidence. Releasing does not discard work already committed. ${forcedClaimReleaseGuidance(ticket.ref, ticket.claim?.by ? String(ticket.claim.by) : undefined)}`,
        ticket,
      };
    }
  }
  if (purpose === 'integration' && !pendingSubmission(ticket)) {
    return {
      ok: false,
      reason: 'submission_required',
      message: `${ticket.ref} has no submission to consume, so an integration closure has nothing to integrate. A submission only exists after its executor ran commit and then submit. When the work shipped outside that flow — the usual case is the orchestrator committing an executor's changes out of the shared tree after it lost its worktree — release the claim (\`sidequest release ${ticket.ref} --by <claim holder>\`) and close it as plain grooming with the shipped commit as evidence, without --integration.`,
      ticket,
    };
  }
  const reason = String(opts.reason || '').trim();
  if (!reason) return { ok: false, reason: 'evidence_required', ticket };
  const by = String(opts.by || '').trim();
  if (!by) return { ok: false, reason: 'identity_required', ticket };
  if (purpose === 'grooming' && pendingSubmission(ticket)) {
    let target: any;
    try {
      target = ticketIntegrationTarget(slug, ticket);
    } catch (error: any) {
      // SQ-383: abandonment must not depend on a resolvable target. With neither the frozen nor
      // the board target resolvable, nothing can show the candidate landed there, so record the
      // abandonment against the frozen branch name and say why no reachability was measured.
      const frozen = ticket.dispatch?.integrationTarget;
      const frozenBranch = String((frozen && typeof frozen === 'object' ? frozen.branch : frozen) || '').trim();
      if (opts.abandonSubmission !== true || !frozenBranch) {
        return { ok: false, reason: 'integration_target_unavailable', ticket, message: String(error?.message || error) };
      }
      target = {
        branch: frozenBranch,
        upstream: frozen && typeof frozen === 'object' ? frozen.upstream : undefined,
        mode: frozen && typeof frozen === 'object' ? frozen.mode : undefined,
        unavailable: String(error?.message || error),
      };
    }
    if (opts.abandonSubmission === true) {
      const abandoned = recordAbandonedSubmission(slug, idOrRef, { target, reason });
      if (!abandoned.ok) return abandoned;
    } else {
      // SQ-407: grooming reconciles the pinned candidate itself, so a candidate whose work landed by
      // rebase, cherry-pick, or fold is proven through the equivalence routes; named landingCommits
      // and the orchestrator-only `attested` method reach them, never a working-tree method. Only
      // groomClose opts in (equivalentLanding); integrate keeps its exact-content contract.
      const deliveredSubmission = recordDeliveredSubmission(slug, idOrRef, {
        target,
        deliveryCommit: ticket.submission?.commit,
        equivalentLanding: true,
        landingCommits: opts.landingCommits,
        ...(String(opts.deliveryMethod || '').trim() === 'attested' ? { deliveryMethod: 'attested' } : {}),
        reason,
      });
      // Refusing without naming the abandonment path leaves grooming with no legal move for a
      // candidate that never landed, which is how these tickets pile up unclosable (SQ-2188). The
      // hint has to key on reachability rather than the refusal code: a stranded candidate is
      // refused for divergence long before the reachability check runs, and a candidate that did
      // land can be refused for reasons abandonment would not fix, like a pending candidate review.
      // SQ-468: a tip_mismatch is the pinned ref naming another commit in the board checkout.
      // Neither retargeting the integration branch nor the abandonment route repairs a ref, so
      // the refusal carries only the ref facts validateIntegrationSubmission already names.
      if (!deliveredSubmission.ok && deliveredSubmission.reason === 'tip_mismatch') return deliveredSubmission;
      if (!deliveredSubmission.ok) {
        const landed = commitScope.submissionCommitReachedIntegrationBranch(readMeta(slug)?.path || '', ticket.submission || {}, target?.branch);
        return landed ? deliveredSubmission : Object.assign({}, deliveredSubmission, {
          message: `${String(deliveredSubmission.message || `${ticket.ref} submission could not be recorded as delivered.`)}${integrationTargetHint(target)} Its candidate is not reachable from ${target?.branch || 'the integration branch'}, so if it never landed (no rebase, cherry-pick, fold, or attested landing carries it) and no longer merges, close it as an abandoned submission instead: \`sidequest groom-close ${ticket.ref} --abandon-submission --reason "<evidence it never landed>"\` (MCP \`abandonSubmission: true\`).`,
        });
      }
    }
  }
  let reconciledDelivery: any = null;
  if (purpose === 'delivery' && pendingSubmission(ticket)) {
    let target: any;
    try {
      target = ticketIntegrationTarget(slug, ticket);
    } catch (error: any) {
      return { ok: false, reason: 'integration_target_unavailable', ticket, message: String(error?.message || error) };
    }
    const recordedSubmission = recordDeliveredSubmission(slug, idOrRef, {
      target,
      deliveryCommit: opts.deliveryCommit,
      deliveryInteractionCommit: opts.deliveryInteractionCommit,
      deliveryMethod: opts.deliveryMethod,
      // SQ-407: a groomClose naming its delivery commit may also prove an equivalent landing.
      equivalentLanding: true,
      landingCommits: opts.landingCommits,
      reason,
    });
    if (!recordedSubmission.ok) return pendingSubmissionDeliveryRefusal(ticket, recordedSubmission, target);
    const integration = recordedSubmission.integration;
    reconciledDelivery = {
      ok: true,
      commit: integration.deliveryCommit,
      target,
      integrationRevision: integration.deliveryRevision,
      integration,
      evidence: reason,
      identity: integration.deliveryIdentity,
    };
  }
  const delivery = purpose === 'delivery' ? reconciledDelivery || recordedDelivery(slug, ticket, opts.deliveryCommit, reason) : null;
  if (delivery && !delivery.ok) return Object.assign({ ticket }, delivery);
  // The fragment check must cover the whole submitted range (dispatch/submission base..delivery
  // commit), not just the delivery tip commit's own diff — a manual delivery after main has
  // already fast-forwarded to the candidate can have a tip commit that touches nothing but the
  // fragment landed earlier in the same range (SQ-186). Prefer the range-wide changedPaths
  // recordDeliveredSubmission already computed via changedIntegrationPaths; recompute from the
  // recorded submission base when that is unavailable; fall back to the tip commit only when no
  // base was ever recorded.
  const deliveredRangePaths = (() => {
    if (!delivery) return [];
    if (Array.isArray(delivery.integration?.changedPaths)) return delivery.integration.changedPaths;
    const repo = readMeta(slug)?.path || '';
    const submissionBase = String(ticket.submission?.base || '').trim();
    const head = String(delivery.commit || '').trim();
    if (!submissionBase || submissionBase === head) return commitPaths(repo, head);
    try {
      return execFileSync('git', ['diff', '--no-ext-diff', '--name-only', '-z', submissionBase, head], {
        cwd: repo,
        encoding: 'utf8',
        windowsHide: true,
        stdio: 'pipe',
      }).split('\0').filter(Boolean).map((file: string) => file.replace(/\\/g, '/'));
    } catch (_: any) {
      return commitPaths(repo, head);
    }
  })();
  const missingFragment = delivery && !commitPublishedUnderReleaseTag(readMeta(slug)?.path, delivery.commit)
    ? missingDeliveredReleaseFragment(readMeta(slug)?.path, ticket.ref, deliveredRangePaths)
    : null;
  if (missingFragment) return {
    ok: false,
    reason: 'missing_release_fragment',
    message: missingReleaseFragmentMessage(ticket.ref, missingFragment.fragmentPath, missingFragment.plugins),
    ticket,
  };
  let mergedPrDelivery: any = null;
  if (purpose === 'integration') {
    const admitted = validateIntegrationSubmission(slug, idOrRef, { requireDeliveredWave: true });
    if (!admitted.ok) return admitted;
    mergedPrDelivery = prMergeDelivery(admitted.ticket);
  }
  const recorded = delivery;
  const advisory = purpose === 'integration' && ticket.highStakes && !recordedReviewPass(ticket) && !linkedReviewPass(slug, ticket)
    ? HIGH_STAKES_REVIEW_WARNING
    : null;
  const result = completeTicket(slug, idOrRef, by, Object.assign({}, opts, {
    body: reason,
    source: `control-plane-${purpose}`,
    completionAuthority: CONTROL_PLANE_COMPLETION,
    completionProvenance: Object.assign(
      { authority: 'control-plane', purpose, reason },
      recorded?.ok ? {
        delivery: {
          commit: recorded.commit,
          targetBranch: recorded.target.branch,
          targetRef: recorded.target.upstream,
          integrationRevision: recorded.integrationRevision,
          evidence: recorded.evidence,
          ...(recorded.upstream ? { upstream: recorded.upstream } : {}),
          ...(recorded.identity ? { identity: recorded.identity } : {}),
        },
      } : mergedPrDelivery ? { delivery: mergedPrDelivery } : {},
    ),
    ...(recorded?.ok ? { recordedDelivery: recorded } : {}),
  }));
  return advisory ? Object.assign(result, { advisory }) : result;
}

function closeTicketForGrooming(slug?: any, idOrRef?: any, opts?: any) {
  return completeTicketAsControlPlane(slug, idOrRef, Object.assign({}, opts, { purpose: 'grooming' }));
}

/* ------------------------------------------------------------------ *
 *  Ready-for-integration submissions (SQ-398)
 *
 *  Executors never publish. A repo-changing executor finishes at a verified
 *  LOCAL commit in its isolated worktree and submits it — commit hash, durable
 *  git ref, the verify command it ran — as a submission riding the ticket. The
 *  ticket stays "doing" with the claim released: ready-for-integration is a
 *  lifecycle of its own, distinct from done. The orchestrator's publish
 *  transaction (see skills/sidequest/references/publishing.md) integrates the
 *  submitted commits under the repo publish lock (lib/publish.js), assigns
 *  versions centrally, reverifies, pushes the configured integration branch, and only then completes the
 *  ticket — which stamps the submission integrated.
 * ------------------------------------------------------------------ */

const { sweepStaleDispatches, sweepStaleClaims: sweepReclaimableClaims } = createSweeps({
  addComment, claimAbandonMs, claimIdleMs, claimReleaseNote, claimReleaseVerdict, dispatchState, expiredPreparedDispatch, getTicket, listProjects, listTickets, migrateLegacyScopeRequest, preparedDispatchTtlMs, putTicket, releaseTicket, setDispatchTerminal, stampDispatchEvent, withTicketLock,
});

function minuteLabel(ms?: any) {
  return Number.isFinite(Number(ms)) ? `${Math.round(Number(ms) / 60000)}m` : 'an unknown time';
}

// Why a held claim survived a sweep. `claimReleaseVerdict` does not compare a
// single clock: a claim carrying a dispatch or an open verification marker is
// governed by the abandon backstop, and the shorter idle threshold — the one
// `list` and the sweep result both advertise — only ever governs a claim with no
// executor dispatch at all. An operator reading the advertised threshold against
// a dispatched claim therefore computes an overdue claim that is not overdue, and
// the sweep used to skip it without saying so (SQ-69). Returns null when there is
// no claim to explain, or when the claim IS reclaimable and something else
// stopped the release.
function claimSkipReason(ticket?: any, now?: any) {
  const claim = ticket && ticket.claim;
  if (!claim || !claim.by) return null;
  const atMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const idleMs = claimIdleAge(ticket, atMs);
  const quiet = minuteLabel(idleMs);
  const idleThresholdMs = claimIdleMs();
  const abandonThresholdMs = claimAbandonMs();
  const verdict = claimReleaseVerdict(ticket, atMs);
  const base = { by: claim.by, at: claim.at || null, idleMs: Number.isFinite(idleMs) ? idleMs : null };
  if (verdict) {
    return Object.assign(base, {
      kind: 'release_refused',
      threshold: null,
      thresholdMs: null,
      reclaimable: verdict.kind,
      reason: `\`${claim.by}\` is reclaimable (${verdict.kind}: ${verdict.reason}) but its release did not go through. Re-run the sweep, and check whether its worktree blocked the release.`,
    });
  }
  const dispatch = dispatchState(ticket);
  if (claimVerification(ticket)) {
    return Object.assign(base, {
      kind: 'verifying',
      threshold: 'abandon',
      thresholdMs: abandonThresholdMs,
      reclaimable: null,
      reason: `\`${claim.by}\` has an open verification marker, so it is governed by the ${minuteLabel(abandonThresholdMs)} unobserved-death backstop, not the ${minuteLabel(idleThresholdMs)} idle threshold. It has been board-quiet ${quiet}. A long verify run is quiet and alive.`,
    });
  }
  if (dispatch) {
    return Object.assign(base, {
      kind: 'dispatched',
      threshold: 'abandon',
      thresholdMs: abandonThresholdMs,
      reclaimable: null,
      reason: `\`${claim.by}\` holds a dispatched claim, so it is governed by the ${minuteLabel(abandonThresholdMs)} unobserved-death backstop, not the ${minuteLabel(idleThresholdMs)} idle threshold — that one only governs a claim with no executor dispatch. It has been board-quiet ${quiet}, which is not process liveness. To reclaim it now, the control plane must force-release it under its own identity with recorded death evidence; never release it under \`${claim.by}\`.`,
    });
  }
  return Object.assign(base, {
    kind: 'undispatched',
    threshold: 'idle',
    thresholdMs: idleThresholdMs,
    reclaimable: null,
    reason: `\`${claim.by}\` holds an undispatched claim board-quiet for ${quiet}, under the ${minuteLabel(idleThresholdMs)} idle threshold that governs it.`,
  });
}

// The sweep releases what it can; this names every claim it left behind and which
// threshold actually governed that decision. Without it the only signal was a
// released count of zero next to an advertised threshold that did not apply
// (SQ-69), which reads as a broken sweep and pushes an operator toward releasing
// under the holder's identity.
function sweepStaleClaims(opts?: any) {
  const result = sweepReclaimableClaims(opts);
  const accountedFor = new Set([
    ...(Array.isArray(result.released) ? result.released : []),
    ...(Array.isArray(result.blocked) ? result.blocked : []),
  ].map((entry: any) => `${entry.project}\u0000${entry.ref}`));
  // A blocked claim is a skipped claim too, so it owes the same reason line.
  for (const entry of Array.isArray(result.blocked) ? result.blocked : []) {
    if (entry.reason) continue;
    entry.reason = entry.kind === 'dirty_shared_tree'
      ? `its verdict said reclaim, but the shared checkout has paths changed after this dispatch baseline: ${(entry.newlyChangedPaths || entry.paths || []).join(', ') || 'none'}. Commit or restore them, then sweep again.`
      : 'its verdict said reclaim, but the shared checkout could not be inspected for uncommitted changes, so the sweep refused to release work it could not see.';
  }
  const skipped: any[] = [];
  for (const project of listProjects({ all: true })) {
    if (opts && opts.project && project.slug !== opts.project) continue;
    for (const ticket of listTickets(project.slug)) {
      if (ticket.archived || ticket.status === 'done') continue;
      if (accountedFor.has(`${project.slug}\u0000${ticket.ref}`)) continue;
      const skip = claimSkipReason(ticket);
      if (skip) skipped.push(Object.assign({ project: project.slug, ref: ticket.ref }, skip));
    }
  }
  return Object.assign(result, {
    skipped,
    // Both thresholds, because neither one alone governs the whole board: each
    // skipped entry names which of the two applied to it.
    thresholds: { idleMs: claimIdleMs(), abandonMs: claimAbandonMs() },
  });
}

// True when a ticket may be handed to a worker running as tier `want`: either the
// worker didn't specify a tier, or the tags match. Every ticket now carries a
// tier, so a filtered tier-X worker only gets exact-tier matches (no untagged
// pass-through).
function modelMatches(ticketModel?: any, want?: any) {
  return !want || ticketModel === want;
}

// The tickets that are ready to be worked right now: not done, not archived, not
// actively claimed, and not blocked by an unfinished ticket. This is the set to
// fan subagents out over (each still claims before working). Priority-ordered.
// opts.model restricts to that tier's work (exact-tier matches only).
// SQ-394: a ticket `dispatch` would refuse from its own stored state (no declared scope for write
// work, repeated no-commit failures, a rejected or stale review binding) is not ready, so it is held
// out of this set, its waves, and the higherPriorityReady notice built from it. readyNotDispatchable
// lists those tickets separately with the refusal and the next step.
function readyCandidates(slug?: any, opts?: any) {
  opts = opts || {};
  const want = opts.model ? classifyModelFilter(opts.model) : 'any';
  if (want === 'unknown') throw new Error(`Unknown model: ${opts.model}`);
  const category = opts.category == null ? null : String(opts.category).trim().toLowerCase();
  return listTickets(slug)
    .filter((t?: any) => !t.archived)
    .filter((t?: any) => t.status !== 'done')
    .filter((t?: any) => t.status !== PARK_STATUS) // parked on a user answer: never ready (US-8)
    .filter((t?: any) => !pendingSubmission(t)) // parked for integration, not for another executor
    .filter((t?: any) => !t.claim || claimReclaimable(t))
    .filter((t?: any) => !isBlocked(slug, t))
    .filter((t?: any) => modelMatches(t.model, want === 'any' ? null : want))
    .filter((t?: any) => !category || t.categoryId === category)
    .sort((a: any, b: any) => {
      const pr = priorityRank(a.priority) - priorityRank(b.priority);
      if (pr !== 0) return pr;
      return String(a.createdAt).localeCompare(String(b.createdAt));
    });
}

function readyTickets(slug?: any, opts?: any) {
  return readyCandidates(slug, opts).filter((t?: any) => !storedDispatchRefusal(slug, t));
}

// Unclaimed, unblocked tickets that dispatch would still refuse, priority-ordered, each with the
// refusal dispatch raises (`reason`), a stable `code`, the `next` step, and the dispatch `override`
// flag when one exists.
function readyNotDispatchable(slug?: any, opts?: any) {
  const rows: any[] = [];
  for (const t of readyCandidates(slug, opts)) {
    const refusal = storedDispatchRefusal(slug, t);
    if (!refusal) continue;
    rows.push({
      ref: t.ref,
      title: t.title,
      priority: t.priority,
      code: refusal.code,
      reason: refusal.reason,
      next: refusal.next,
      ...(refusal.override ? { override: refusal.override } : {}),
    });
  }
  return rows;
}

// Atomically claim the best available ticket in a project: highest priority
// first, oldest-first within a priority. Skips done tickets and ones actively
// claimed by another worker. Returns { ok:true, ticket } or { reason:'empty' }.
function claimNext(slug?: any, by?: any, opts?: any) {
  opts = opts || {};
  by = String(by || 'agent');
  const want = opts.model ? classifyModelFilter(opts.model) : 'any';
  if (want === 'unknown') throw new Error(`Unknown model: ${opts.model}`);
  const category = opts.category == null ? null : String(opts.category).trim().toLowerCase();
  const candidates = listTickets(slug)
    .filter((t?: any) => !t.archived)
    .filter((t?: any) => t.status !== 'done')
    .filter((t?: any) => t.status !== PARK_STATUS) // parked on a user answer: never ready (US-8)
    .filter((t?: any) => !pendingSubmission(t)) // parked for integration, not for another executor
    .filter((t?: any) => !t.claim || claimReclaimable(t) || t.claim.by === by)
    .filter((t?: any) => !opts.priority || t.priority === String(opts.priority).toLowerCase())
    .filter((t?: any) => modelMatches(t.model, want === 'any' ? null : want))
    .filter((t?: any) => !category || t.categoryId === category) // a tier-X worker only claims X-tagged work
    .filter((t?: any) => opts.includeBlocked || !isBlocked(slug, t)) // never auto-hand-out blocked work
    .sort((a: any, b: any) => {
      const pr = priorityRank(a.priority) - priorityRank(b.priority);
      if (pr !== 0) return pr;
      return String(a.createdAt).localeCompare(String(b.createdAt));
    });
  // SQ-394: deliberately NOT filtered by storedDispatchRefusal. On a routed board a non-direct claim
  // refuses dispatch_required (skipped below), so this hands out only direct inline claims, which
  // never pass through dispatch; dispatch's stored-state refusals do not apply to them, and a bound
  // candidate is still refused by claimTicket itself (candidate_review_locked).
  for (const cand of candidates) {
    const res = claimTicket(slug, cand.id, by, { direct: !!opts.direct, reason: opts.reason, source: opts.source, sessionId: opts.sessionId });
    if (res.ok || res.reason === 'direct_not_allowed' || res.reason === 'direct_reason_required') return res;
    // Lost the race or it changed under us — try the next candidate.
  }
  return { ok: false, reason: 'empty' };
}

// Assign (or, with a null/blank assignee, unassign) a ticket. Assignment is a
// persistent "who owns this" marker — unlike claimTicket it has no TTL, does not
// move the ticket to "doing", and does not gate ready/next. It's how a human
// takes a ticket for themselves (assignee "you") or an agent hands one back.
function assignTicket(slug?: any, idOrRef?: any, assignee?: any, opts?: any) {
  opts = opts || {};
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: 'not_found' };
  return withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id);
    if (!t) return { ok: false, reason: 'not_found' };
    t.assignee = normalizeAssignee(assignee);
    t.lastEventType = 'edit';
    t.lastEventSource = opts.source ? String(opts.source) : 'cli';
    t.updatedAt = new Date().toISOString();
    putTicket(slug, t);
    return { ok: true, ticket: t };
  });
}

/* ------------------------------------------------------------------ *
 *  Stories (a user story groups tickets and tints their cards)
 *
 *  Stored one JSON file per story under projects/<slug>/stories/, minted US-1,
 *  US-2, … from meta.storySeq — deliberately parallel to how tickets live under
 *  tickets/ with SQ-N refs. A ticket points at its story by the story's stable
 *  id (ticket.storyId), never its ref, so renumbering or ref lookups can't orphan
 *  the link. Lower-contention than tickets (created/edited rarely, one human),
 *  so these use a plain read-modify-write rather than the per-item lock tickets need.
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 *  Comments
 *
 *  Appends happen under the ticket lock so two simultaneous comments never
 *  clobber each other.
 * ------------------------------------------------------------------ */

// Age is reported, never acted on. `reclaimable` is the verdict that actually
// governs a sweep, so a reader can tell "long-running" from "gone".
function claimPulse(ticket?: any, now?: any) {
  const claim = ticket && ticket.claim;
  if (!claim || !claim.by) return null;
  const atMs = Date.parse(claim.at);
  const idleMs = claimIdleAge(ticket, now);
  const verdict = claimReleaseVerdict(ticket, now);
  return {
    by: claim.by,
    at: claim.at,
    ageMs: Number.isFinite(atMs) ? Math.max(0, now - atMs) : null,
    idleMs: Number.isFinite(idleMs) ? idleMs : null,
    reclaimable: verdict ? verdict.kind : null,
    verifying: Boolean(claimVerification(ticket)),
  };
}

/* ------------------------------------------------------------------ *
 *  Notifications
 *
 *  A single, persistent, per-user queue (one notifications.json under
 *  projectsRoot(), a sibling to the project dirs). Unlike the old client-side
 *  toasts/badges — which were derived on the fly from ticket diffs and lost on
 *  reload — these survive a server restart, because reminders must be able to
 *  fire even when no dashboard tab is open. Appends/mutations go through a single
 *  queue lock so two writers can never clobber each other, mirroring the
 *  read-modify-write-under-lock pattern used for tickets.
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 *  Worker registry (session -> the claims it holds)
 *
 *  The claim TTL (default 60 min) is the backstop that frees a crashed worker's
 *  ticket. But when a *session* ends cleanly, we know its claims are dead right
 *  then — no reason to make a dependent wait out the TTL. The SessionEnd hook
 *  fires on that boundary; it has the session id but a claim is tagged
 *  only with an opaque `--by`. This tiny registry is the missing link: it maps a
 *  session id to the claims taken under it, so reconcileSession() can release
 *  exactly those (and only those — never another live session's) on the spot.
 *
 *  One file, projects/workers.json, a sibling to notifications.json:
 *    { sessions: { <sessionId>: { updatedAt, claims: [{ slug, ticketId, by, at }] } } }
 *
 *  Fail-soft throughout: a missing/garbage file degrades to an empty registry,
 *  and any hiccup here must never break a claim (the TTL still covers us). The
 *  registry is an OPTIMIZATION over the TTL, not a new source of truth — nothing
 *  reads it to decide whether a claim is valid, only to speed up releasing it.
 * ------------------------------------------------------------------ */

// Sessions untouched for this long with no live claims are pruned on write, so
// the file can't grow forever from sessions that ended without a reconcile hook.
/* ------------------------------------------------------------------ *
 *  Server lockfile (used by CLI + server to find/reuse a running dashboard)
 * ------------------------------------------------------------------ */

const { readServerInfo, writeServerInfo, clearServerInfo } = createServer({ database, deleteCachedRow, readGlobal, writeGlobal });

const stories = createStories({
  autoStoryColor,
  claimReclaimable,
  crypto,
  database,
  deleteCachedRow,
  db,
  getTicket,
  listTickets,
  nextStorySeq,
  parseStoryColor,
  putStory,
  putTicket,
  transaction,
  updateTicket,
});
const {
  STORY_DECISION_LOG_BRIEFING_MAX_BYTES,
  STORY_EXECUTION_CONTRACT_MAX_BYTES,
  STORY_EXECUTION_CONTRACT_PAGE_MAX_BYTES,
  STORY_LOG_ENTRY_ADVISORY_BYTES,
  STORY_LOG_ENTRY_TEXT_MAX_BYTES,
  appendStoryLogEntry,
  coerceStoryId,
  createStory,
  deleteStory,
  getStory,
  listStories,
  normalizeStoryLogEntry,
  rotateStoryLog,
  storyLogEntryAdvisory,
  storyDecisionLog,
  storyDecisionLogWarnings,
  storyExecutionContract,
  storyExecutionContractPage,
  storyReadPayload,
  updateStory,
} = stories;

projectsLayer = createProjects({
  acquireLock, assetsDir, claimReclaimable, cloneCached, database, db, defaultAlwaysInScope, defaultProjectName,
  deleteCachedRow, ensureDir, fs, invalidateStoreCaches, listStories, listTickets, nearestRepoRoot, normalizeForHash,
  path, projectDir, putProject, putStory, putTicket, releaseLock, residentCache, slugify, sourceRevisionAdapterForPath, ticketsDir, transaction,
});

warningsLayer = createWarnings({
  boardConfig, categoryReadOnly, claimReclaimable, coerceEffort, commitScope, contractCollisionReasons, dispatchReadOnly,
  dispatchState, execFileSync, fs, getTicket, integrationTarget, listTickets, normalizeContracts, normalizeFiles,
  normalizeRouteModel, overlappingScopePaths, path, pulseDispatchState, readMeta, readOnlyOverrideActive, spawnSync, ticketCategory,
});
DISPATCH_DESCRIPTION_MIN = warningsLayer.DISPATCH_DESCRIPTION_MIN;

const { boundedExcerpt, changesPayload, commentHistory, pulsePayload } = createPulse({
  boardConfig,
  checkpointProjection,
  claimPulse,
  claimIdleMs,
  claimReleaseVerdict,
  claimVerification,
  commitScope,
  dispatchState,
  effectiveScope,
  execFileSync,
  findAwaitingMergeWaves,
  getTicket,
  listTickets,
  normalizeRoute,
  oracleProjection,
  pulseDispatchState,
  readMeta,
  storyContractDriftWarnings,
  storyDecisionLogWarnings,
  submissionProjection,
});

function externalLinkTicket(slug?: any, idOrRef?: any) {
  const ticket = getTicket(slug, idOrRef);
  if (!ticket) throw new Error(`no ticket "${idOrRef}"`);
  return ticket;
}

function addExternalLink(slug?: any, idOrRef?: any, link?: any) {
  const ticket = externalLinkTicket(slug, idOrRef);
  const provider = String(link?.provider || '').trim().toLowerCase();
  const repo = String(link?.repo || '').trim().toLowerCase();
  const number = Number(link?.number);
  const url = String(link?.url || '').trim();
  if (provider !== 'github' || !repo || !Number.isInteger(number) || number < 1 || !url) throw new Error('invalid external link');
  transaction(() => {
    database().prepare('INSERT OR IGNORE INTO external_links (ticket_id, provider, repo, number, url, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ticket.id, provider, repo, number, url, new Date().toISOString());
  });
  return listExternalLinks(slug, { ticketId: ticket.id }).find((row?: any) => row.provider === provider && row.repo === repo && row.number === number);
}

function removeExternalLink(slug?: any, idOrRef?: any, link?: any) {
  const ticket = externalLinkTicket(slug, idOrRef);
  const provider = String(link?.provider || '').trim().toLowerCase();
  const repo = String(link?.repo || '').trim().toLowerCase();
  const number = Number(link?.number);
  if (provider !== 'github' || !repo || !Number.isInteger(number) || number < 1) throw new Error('invalid external link');
  database().prepare('DELETE FROM external_links WHERE ticket_id = ? AND provider = ? AND repo = ? AND number = ?')
    .run(ticket.id, provider, repo, number);
  return { ok: true, ticketId: ticket.id };
}

function listExternalLinks(slug?: any, options: any = {}) {
  const ticketId = options.ticketId == null ? null : externalLinkTicket(slug, options.ticketId).id;
  const rows = database().prepare(`SELECT e.ticket_id AS ticketId, t.ref AS ref, e.provider AS provider, e.repo AS repo, e.number AS number, e.url AS url, e.created_at AS createdAt FROM external_links e JOIN tickets t ON t.id = e.ticket_id WHERE t.project = ?${ticketId ? ' AND e.ticket_id = ?' : ''} ORDER BY e.created_at, e.repo, e.number`).all(...(ticketId ? [String(slug || ''), ticketId] : [String(slug || '')]));
  return rows.map((row?: any) => Object.assign({}, row, { number: Number(row.number) }));
}

const GITHUB_REMOTE_HOSTS = new Set(['github.com', 'www.github.com', 'ssh.github.com']);

/** Splits a git remote into host and repository path: URL form (https://, ssh://, git://) or scp form (user@host:path). */
function parseGitRemote(remote?: any): { host: string; path: string; ssh: boolean } | null {
  const value = String(remote || '').trim();
  let match = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^/:]+)(?::\d*)?\/(.+)$/i.exec(value);
  if (match) return { host: match[2]!.toLowerCase(), path: match[3]!, ssh: /ssh/i.test(match[1]!) };
  match = /^(?:[^@/:]+@)?([^/:\s]+):(?!\/\/)(.+)$/.exec(value);
  if (match) return { host: match[1]!.toLowerCase(), path: match[2]!, ssh: true };
  return null;
}

/** `ssh -G` prints the effective config for a host without connecting, so it resolves a Host alias offline. */
function resolveSshHostname(host: string): string {
  const out = String(execFileSync('ssh', ['-G', host], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5_000, killSignal: 'SIGKILL' }));
  const line = /^hostname\s+(\S+)\s*$/im.exec(out);
  return line ? line[1]!.toLowerCase() : '';
}

// SQ-530: `#N` used to accept only a remote whose text contains github.com, so an SSH host alias
// (git@personal-github:owner/repo.git, a Host entry in ~/.ssh/config pointing at github.com) was
// refused as "not a GitHub remote". An SSH remote's host is now resolved through the ssh config.
function githubRepoFromRemote(remote?: any, options: any = {}): { repo: string | null; host: string; resolvedHost: string } {
  const parsed = parseGitRemote(remote);
  if (!parsed) return { repo: null, host: '', resolvedHost: '' };
  let resolvedHost = parsed.host;
  if (!GITHUB_REMOTE_HOSTS.has(resolvedHost) && parsed.ssh && !parsed.host.startsWith('-')) {
    const resolve = typeof options.resolveSshHost === 'function' ? options.resolveSshHost : resolveSshHostname;
    try { resolvedHost = String(resolve(parsed.host) || '').trim().toLowerCase() || parsed.host; } catch (_) { resolvedHost = parsed.host; }
  }
  if (!GITHUB_REMOTE_HOSTS.has(resolvedHost)) return { repo: null, host: parsed.host, resolvedHost };
  const repoPath = parsed.path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const repo = /^[^/\s]+\/[^/\s]+$/.test(repoPath) ? repoPath.toLowerCase() : null;
  return { repo, host: parsed.host, resolvedHost };
}

function originGitHubRepo(slug?: any, options: any = {}): string {
  const where = readMeta(slug)?.path;
  if (!where) throw new Error(`issue: #N resolves against the project's origin remote, but board ${slug} records no project path. Pass the issue URL or owner/repo#N instead.`);
  let origin = '';
  try {
    origin = String(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: where, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })).trim();
  } catch (error: any) {
    const detail = String(error?.stderr || error?.message || error || '').replace(/\s+/g, ' ').trim();
    throw new Error(`issue: #N could not read the origin remote in ${where}${detail ? ` (${detail})` : ''}. Pass the issue URL or owner/repo#N instead.`);
  }
  const { repo, host, resolvedHost } = githubRepoFromRemote(origin, options);
  if (repo) return repo;
  const hostNote = host && resolvedHost && resolvedHost !== host ? `; ssh host ${host} resolves to ${resolvedHost}` : '';
  throw new Error(`issue: #N needs an origin remote on github.com with an owner/repo path, but origin in ${where} is ${origin || '(empty)'}${hostNote}. Pass the issue URL or owner/repo#N instead.`);
}

function parseGitHubIssue(slug?: any, input?: any, options: any = {}) {
  const value = String(input || '').trim();
  let repo = ''; let number = 0;
  let match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)\/?$/i.exec(value) || /^([^/\s]+\/[^/#\s]+)#(\d+)$/i.exec(value);
  if (match) { repo = match[1]!.toLowerCase(); number = Number(match[2]!); }
  else if (/^#\d+$/.test(value)) {
    repo = originGitHubRepo(slug, options); number = Number(value.slice(1));
  } else throw new Error('issue: expected a GitHub issue URL, owner/repo#N, or #N.');
  if (!Number.isInteger(number) || number < 1) throw new Error('issue: expected a positive issue number.');
  return { provider: 'github', repo, number, url: `https://github.com/${repo}/issues/${number}` };
}

const ISSUE_IMPORT_GH_TIMEOUT_MS = 30_000;

function issueImportRefusal(reason: string, message: string, guidance: string) {
  return Object.assign(new Error(`${message} ${guidance}`), { reason, guidance });
}

function defaultIssueImportGh(program: string, arguments_: string[]) {
  return execFileSync(program, arguments_, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: ISSUE_IMPORT_GH_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 });
}

// SQ-438: the intake half of issue tracking. Every refusal runs before the ticket exists, so a gh
// failure, a closed issue or an existing link never leaves a ticket behind; the link is written
// through addExternalLink, the same row issue_link writes and the release audit reads.
function createTicketFromIssue(slug?: any, fields: any = {}, issueInput?: any, reviewTarget?: any, options: any = {}) {
  const link = parseGitHubIssue(slug, issueInput);
  const label = `${link.repo}#${link.number}`;
  const existing = listExternalLinks(slug, {}).filter((row?: any) => row.provider === 'github' && row.repo === link.repo && row.number === link.number);
  if (existing.length) {
    const owners = existing.map((row?: any) => {
      const ticket = getTicket(slug, row.ticketId);
      return `${row.ref}${ticket ? ` (${ticket.status})` : ''}`;
    });
    throw issueImportRefusal('issue_already_linked', `add: ${label} is already linked to ${owners.join(', ')}; no ticket was created.`,
      `Work it on ${existing[0].ref}. To relate another ticket to the same issue on purpose, file without issue and call issue_link on it.`);
  }
  const gh = typeof options.gh === 'function' ? options.gh : defaultIssueImportGh;
  let issue: any = null;
  let fetchError = '';
  try {
    issue = JSON.parse(String(gh('gh', ['issue', 'view', String(link.number), '--repo', link.repo, '--json', 'number,state,title,body,url'])));
  } catch (error: any) {
    fetchError = String(error?.stderr || error?.message || error || 'gh failed').replace(/\s+/g, ' ').trim().slice(0, 300);
  }
  if (!issue || typeof issue !== 'object' || Number(issue.number) !== link.number) {
    throw issueImportRefusal('issue_fetch_failed', `add: could not read ${label} with gh${fetchError ? ` (${fetchError})` : ''}; no ticket was created.`,
      'Check that gh is installed and authenticated (gh auth status) and that the issue exists, then retry; or file without issue.');
  }
  if (String(issue.state || '').toUpperCase() !== 'OPEN') {
    throw issueImportRefusal('issue_closed', `add: ${label} is ${String(issue.state || 'not open').toLowerCase()}; a closed issue is not work to import. No ticket was created.`,
      'Reopen it on GitHub first if the work is real, or file without issue.');
  }
  const url = typeof issue.url === 'string' && issue.url.trim() ? issue.url.trim() : link.url;
  const body = String(issue.body || '').trim();
  const explicitTitle = String(fields.title || '').trim();
  const explicitDescription = String(fields.description || '').trim();
  const description = explicitDescription
    ? (explicitDescription.includes(url) ? explicitDescription : `${explicitDescription}\n\nGitHub issue: ${url}`)
    : `GitHub issue: ${url}${body ? `\n\n${body}` : ''}`;
  const created = createTicket(slug, Object.assign({}, fields, { title: explicitTitle || String(issue.title || '').trim() || label, description }), reviewTarget);
  let recorded;
  try {
    recorded = addExternalLink(slug, created.ref, link);
  } catch (error: unknown) {
    // Never leave a half-linked ticket: the ticket exists only together with its link.
    try { deleteTicket(slug, created.ref, { allowLiveClaimDeletion: true }); } catch (_) { /* surfaced by the rethrow */ }
    throw error;
  }
  return { ticket: created, link: recorded };
}

module.exports = {
  VALID_STATUS,
  VALID_PRIORITY,
  VALID_EFFORTS,
  CLAUDE_RUNTIMES,
  ROUTING_FALLBACK_DEFAULT,
  EXECUTOR_ANCHORS_MAX,
  EXECUTOR_VERIFY_MAX,
  DECLARED_FILES_MAX,
  CONTRACT_NAMES_MAX,
  LABELS_MAX,
  DISPATCH_DESCRIPTION_MIN,
  dispatchDescriptionError,
  dispatchVerifyCommandError,
  dispatchDeclaredFiles,
  dispatchWorkspace,
  dispatchWarnings,
  dispatchHigherPriorityReady,
  staleWorktreeCwdWarning,
  dispatchUncertaintyWarnings,
  ticketReferenceWarnings,
  ticketCategoryWarnings,
  scopeConsumerWarningDetails,
  ticketPlanningWarnings,
  presentWarnings,
  coerceComplexity,
  legacyCategoryForComplexity,
  applyDerivedRouting,
  getModelVocab,
  modelsPayload,
  routingModels,
  normalizeRoute,
  availableRoute,
  resolveModelId,
  resolveExec,
  resolveReportedExec,
  normalizeReportedModel,
  resolvedDispatchRoute,
  spawnDescription,
  SHARED_TREE_ARTIFACT_MARKER,
  sharedTreeArtifactRequested,
  categoryArtifactRoot,
  sharedTreeArtifactMode,
  resolveTicketRoute,
  resolveCategoryRoute,
  projectDispatchAdmission,
  claudeQuotaFailure,
  classifyDispatchFailure,
  classifyModelFilter,
  getRoutingFallback,
  setRoutingFallback,
  dispatchEffortCarrier,
  setDispatchEffortCarrier,
  configuredDispatchPins,
  mutateRoutingPolicy,
  routingProfileSettings,
  listRoutingProfiles,
  routingProfileDetails,
  createRoutingProfile,
  editRoutingProfile,
  retireRoutingProfile,
  routingProfileHygiene,
  repointRoutingProfiles,
  promoteRoutingProfile,
  getRoutingProfile,
  projectRoutingProfile,
  setProjectRoutingProfile,
  setNewProjectRoutingProfile,
  routingProfileEntries,
  routingProfileCategory,
  setRoutingProfileCategory,
  removeRoutingProfileCategory,
  getCategories,
  getCategoryRoutePairs,
  getCategory,
  getProjectCategories,
  setProjectCategory,
  detachCategory,
  removeProjectCategory,
  setCategory,
  removeCategory,
  homeRoot,
  projectsRoot,
  serverFile,
  slugify,
  nearestRepoRoot,
  sessionProjectRoot,
  mainWorktreeRoot,
  projectDir,
  ensureProject,
  registerSourceRevisionCapability,
  sourceRevisionAdapterFacts,
  readMeta,
  boardConfig,
  setBoardConfig,
  integrationTarget,
  normalizeDeliveryMode,
  normalizeDeliveryChannel,
  resolveDeliveryConfig,
  validateIntegrationSubmission,
  recordDeliveredSubmission,
  recordAbandonedSubmission,
  integrateSubmission,
  integrateSubmissionWave,
  submissionUsesGit,
  closeSubmissionAsSuperseded,
  verifyIntegration,
  effectiveScope,
  // Re-exported for the read-only briefing preview (SQ-356); see store/dispatch.js.
  preparedVerificationRequirement,
  ticketEvidenceDirectory,
  executionScope,
  foreignCommitPaths,
  foreignCommitPathsMessage,
  VERIFY_ORACLE_KINDS,
  normalizeVerifyOracleKind,
  attestationErrors,
  verifyOracleErrors,
  verifyCommandErrors,
  verifyCommandError,
  completionTreeCheck,
  listProjects,
  findProject,
  archiveProject,
  unarchiveProject,
  deleteProjectExact,
  mergeProject,
  setProjectNotify,
  setProjectRouting,
  projectRoutingEnabled,
  copyAsset,
  saveAssetData,
  assetPath,
  PLAN_ASSET_NAME,
  PLAN_BODY_MAX_BYTES,
  writeTicketPlan,
  ticketPlanInfo,
  appendExperimentEntry,
  applyExperimentVerdict,
  appendOverturnLine,
  experimentPacket,
  listTickets,
  worktreeGcTickets,
  worktreeGcProjects,
  worktreeGcCandidateCursor,
  recordWorktreeGcCandidateCursor,
  listAllProjectTickets,
  getTicket,
  liveClaimsForRef,
  addExternalLink,
  removeExternalLink,
  listExternalLinks,
  parseGitHubIssue,
  githubRepoFromRemote,
  createTicketFromIssue,
  createTicket,
  updateTicket,
  deleteTicket,
  dispatchReadOnly,
  submissionReviewRelation,
  stableExecutorName,
  canonicalPreparedDispatchExecutor,
  executorClaimDispatchRefusal,
  sharedTreeRuntimeRefusal,
  prepareDispatch,
  syncLiveDispatchVerification,
  readDispatchBriefing,
  recoverLiveClaimDispatch,
  dispatchTokenForRequest,
  isSupersededDispatchToken,
  recordDispatchLaunch,
  recordDispatchAgentFailure,
  recoverDispatchQuotaFailure,
  bindDispatchWorktreeCreation,
  dispatchWorktreeCreationBoards,
  completeDispatchWorktreeCreation,
  recordDispatchWorktreeProvisioningFailure,
  recoverDispatchWorktreeCreation,
  rollbackDispatchWorktreeCreation,
  bindDispatchAgent,
  dispatchIdentityDiagnosis,
  dispatchIsolationExpectation,
  dispatchUnboundClaim,
  recordSanctionedCommit,
  activeSharedTreeClaim,
  isolatedDispatchWithMissingWorktree,
  terminalDispatchTarget,
  terminalDispatchForIdle,
  markDispatchStopped,
  reconcileLaunchedDispatches,
  claimAdmission,
  bindClaimRuntimeIdentity,
  claimTicket,
  releaseTicket,
  unparkTicket,
  completeTicket,
  workingTreeDeliveryCandidate,
  externalDeliverableCloseout,
  completeTicketAsControlPlane,
  missingReleaseFragment,
  missingDeliveredReleaseFragment,
  missingReleaseFragmentMessage,
  unrecordedSanctionedCommitWarning,
  clearUnclaimedDispatch,
  closeTicketForGrooming,
  makeWorkedBy,
  checkpointTicket,
  checkpointProjection,
  oracleProjection,
  clearOracleMarker,
  checkpointTtlMs,
  DEFAULT_CHECKPOINT_TTL_MIN,
  MAX_CHECKPOINT_TTL_MIN,
  REJECTION_REVIEW_MAX,
  REJECTION_REASON_MAX,
  submissionOwnershipFailure,
  submitTicket,
  recordVerificationCapture,
  recordSubmissionRejection,
  reconcileSubmissionRejections,
  reworkSubmission,
  clearSubmission,
  assembleSubmissionWave,
  recordSubmissionWaveDelivery,
  markWaveAwaitingMerge,
  findAwaitingMergeWaves,
  readWavePr,
  setGitHubPrPort,
  pendingSubmission,
  submissionReadiness,
  submissionsPayload,
  claimNext,
  assignTicket,
  readyTickets,
  readyNotDispatchable,
  readyWaves,
  readyWaveDependencies,
  scopesOverlap,
  normalizeFiles,
  scopeExpansionFiles,
  scopeExpansionCommand,
  requestScope,
  migrateLegacyScopeRequest,
  normalizeContracts,
  contractCollisionReasons,
  STORY_PALETTE,
  STORY_COLOR_NAMES,
  STORY_EXECUTION_CONTRACT_MAX_BYTES,
  STORY_EXECUTION_CONTRACT_PAGE_MAX_BYTES,
  STORY_DECISION_LOG_BRIEFING_MAX_BYTES,
  STORY_LOG_ENTRY_ADVISORY_BYTES,
  STORY_LOG_ENTRY_TEXT_MAX_BYTES,
  storyExecutionContract,
  storyExecutionContractPage,
  normalizeStoryLogEntry,
  rotateStoryLog,
  storyLogEntryAdvisory,
  storyDecisionLog,
  storyReadPayload,
  appendStoryLogEntry,
  storyDecisionLogWarnings,
  listStories,
  getStory,
  createStory,
  updateStory,
  deleteStory,
  addComment,
  linkTickets,
  unlinkTickets,
  openBlockers,
  isBlocked,
  briefTicket,
  listPayload,
  readyPayload,
  pulsePayload,
  claimPulse,
  changesPayload,
  boundedExcerpt,
  commentHistory,
  archiveTicket,
  unarchiveTicket,
  archiveAllDone,
  listArchived,
  listActive,
  autoReleasedClaimMessage,
  claimReclaimable,
  claimMaySubmit,
  claimReleaseVerdict,
  claimSkipReason,
  claimActivityMs,
  releaseCommentBody,
  technicalBlockerRelease,
  touchClaim,
  claimIdleMs,
  claimAbandonMs,
  preparedDispatchTtlMs,
  DEFAULT_CLAIM_IDLE_MIN,
  DEFAULT_CLAIM_ABANDON_MIN,
  DEFAULT_PREPARED_DISPATCH_TTL_HOURS,
  sweepStaleClaims,
  sweepStaleDispatches,
  normalizeLabels,
  NOTIFICATION_KINDS,
  listNotifications,
  addNotification,
  markRead,
  markAllRead,
  dismiss,
  pruneRead,
  getNotifyPrefs,
  setNotifyPrefs,
  pendingReminders,
  getPendingReminder,
  setReminder,
  cancelReminder,
  fireDueReminders,
  readServerInfo,
  writeServerInfo,
  clearServerInfo,
  registerWorker,
  unregisterClaim,
  markLongRunFlagged,
  reconcileSession,
  sessionClaims,
  // Lock primitives (SQ-273), exported so the lock-order contract in store/locks.ts is testable.
  setDispatchPlanObserver,
  ticketLockPath,
  transaction,
  withTicketFileLock,
  withTicketLock,
  withTicketLocks,
};
