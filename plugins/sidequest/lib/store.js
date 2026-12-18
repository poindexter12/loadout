"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { dispatchLaunchName, isReadOnlyExecutor, stableClaudeName, stableDispatchName, stableReadOnlyClaudeName, stableReadOnlyDispatchName, stablePinnedDispatchName, stableReadOnlyPinnedDispatchName, dispatchPinToken } = require("./exec-names.js");
const crypto = require("crypto");
const { execFileSync, spawnSync } = require("child_process");
const db = require("./db.js");
const sourceRevisionCapability = require("./source-revision-capability.js");
const {
  filesystemSnapshotCapability,
  filesystemSnapshotRevision,
  registerSourceRevisionCapability,
  sourceRevision,
  sourceRevisionAdapterFacts: resolveSourceRevisionAdapterFacts
} = sourceRevisionCapability;
const { DEFAULT_CATEGORIES, ROUTING_PROFILE_SEED_REVISION, starterGatewayCapabilitiesFor, starterRoutingProfilesFor } = require("./category-defaults.js");
const commitScope = require("./commit-scope.js");
const { commitPaths } = commitScope;
const { preferredWorktreeIntegrationTarget, agentWorktreePath, agentWorktreeCandidates, resolvedAgentWorktree, reclaimUnclaimedDispatchWorktree } = require("./worktrees.js");
const { canonicalPath, checkoutInstanceIdentity, checkoutLayout, createWorktreeLease, worktreeResumeDecision, isCanonicalRegisteredWorktree } = require("./kernel/worktree.js");
const { reviewLockMessage } = require("./kernel/review-binding.js");
const { migrateIfNeeded } = require("./migrate.js");
const { catalogStateFingerprint, configuredExternalModelProvider, discoverExternalModels, gatewayProbesDeferred, providerReadiness } = require("./discovery.js");
const telemetry = require("./telemetry.js");
const { forcedClaimReleaseGuidance, negativeControlRecoveryGuidance, routingDisabledMessage } = require("./refusal-guidance.js");
const { canonicalPreparedDispatchExecutor, normalizePreparedDispatch } = require("./prepared-dispatch.js");
const { assertSidequestInstall, checkSidequestInstall, assertDispatchTransport, ensurePythonIoEncoding, localAheadOfUpstreamWarning } = require("./dispatch-preflight.js");
const { prepareAttempt, prepareDirectAttempt, transitionAttempt, attemptDiagnostic, VERIFICATION_KINDS } = require("./kernel/index.js");
const { landedRemoteFromTarget, proveLandedOnRemote } = require("./store/landed-authority.js");
const { createAssets } = require("./store/assets.js");
const { createNotifications } = require("./store/notifications.js");
const { createWorkers } = require("./store/workers.js");
const { createStories } = require("./store/stories.js");
const { createComments } = require("./store/comments.js");
const { createPlans } = require("./store/plans.js");
const { createReads } = require("./store/reads.js");
const {
  PARK_STATUS,
  createClaims,
  heldParkQuestions,
  openBlockingQuestions,
  parkCommentBody,
  parkQuestionStates,
  unparkCommentBody
} = require("./store/claims.js");
const questionLog = require("./store/question-log.js");
const { createLocks } = require("./store/locks.js");
const { createPulse } = require("./store/pulse.js");
const { createRouting } = require("./store/routing.js");
const { createTickets } = require("./store/tickets.js");
const { createSubmissions } = require("./store/submissions.js");
const { createDispatch, preparedVerificationRequirement, pinnedVerifierNotice } = require("./store/dispatch.js");
const { createPaths } = require("./store/paths.js");
const { resolveSidequestHome } = require("./claude-home.js");
const { createCache } = require("./store/cache.js");
const { createConfig } = require("./store/config.js");
const { createSweeps } = require("./store/sweeps.js");
const { createServer } = require("./store/server.js");
const { createProjects } = require("./store/projects.js");
const { createWarnings } = require("./store/warnings.js");
let cacheLayer;
function sqliteDataVersion(...args) {
  return cacheLayer.sqliteDataVersion(...args);
}
function newStoreCache(...args) {
  return cacheLayer.newStoreCache(...args);
}
function residentCache(...args) {
  return cacheLayer.residentCache(...args);
}
function invalidateStoreCaches(...args) {
  return cacheLayer.invalidateStoreCaches(...args);
}
function putCachedRow(...args) {
  return cacheLayer.putCachedRow(...args);
}
function deleteCachedRow(...args) {
  return cacheLayer.deleteCachedRow(...args);
}
function cloneCached(...args) {
  return cacheLayer.cloneCached(...args);
}
function ensureDir(...args) {
  return cacheLayer.ensureDir(...args);
}
let configLayer;
function defaultProjectName(...args) {
  return configLayer.defaultProjectName(...args);
}
function normalizeAlwaysInScope(...args) {
  return configLayer.normalizeAlwaysInScope(...args);
}
function normalizeReadOnlyDeniedTools(...args) {
  return configLayer.normalizeReadOnlyDeniedTools(...args);
}
function normalizeGeneratedPairPath(...args) {
  return configLayer.normalizeGeneratedPairPath(...args);
}
function normalizeGeneratedPairs(...args) {
  return configLayer.normalizeGeneratedPairs(...args);
}
function generatedPathFor(...args) {
  return configLayer.generatedPathFor(...args);
}
function trackedGeneratedPaths(...args) {
  return configLayer.trackedGeneratedPaths(...args);
}
function defaultAlwaysInScope(...args) {
  return configLayer.defaultAlwaysInScope(...args);
}
function normalizeDeliveryMode(...args) {
  return configLayer.normalizeDeliveryMode(...args);
}
function normalizeDeliveryChannel(...args) {
  return configLayer.normalizeDeliveryChannel(...args);
}
function resolveDeliveryConfig(...args) {
  return configLayer.resolveDeliveryConfig(...args);
}
function normalizeIntegrationMode(...args) {
  return configLayer.normalizeIntegrationMode(...args);
}
function normalizeIntegrationBranch(...args) {
  return configLayer.normalizeIntegrationBranch(...args);
}
function normalizeWorktreeIsolation(...args) {
  return configLayer.normalizeWorktreeIsolation(...args);
}
function normalizeAutoApproveTestScope(...args) {
  return configLayer.normalizeAutoApproveTestScope(...args);
}
function normalizeWorktreeSetup(...args) {
  return configLayer.normalizeWorktreeSetup(...args);
}
function normalizeIntegrationVerifyTimeoutMs(...args) {
  return configLayer.normalizeIntegrationVerifyTimeoutMs(...args);
}
function hasOriginRemote(...args) {
  return configLayer.hasOriginRemote(...args);
}
function integrationBranchExists(...args) {
  return configLayer.integrationBranchExists(...args);
}
function integrationTarget(...args) {
  return configLayer.integrationTarget(...args);
}
function integrationTargetCommit(...args) {
  return configLayer.integrationTargetCommit(...args);
}
function normalizeBoardName(...args) {
  return configLayer.normalizeBoardName(...args);
}
function boardConfig(...args) {
  return configLayer.boardConfig(...args);
}
function setBoardConfig(...args) {
  return configLayer.setBoardConfig(...args);
}
function effectiveScope(...args) {
  return configLayer.effectiveScope(...args);
}
function submittedScope(ticket) {
  const submission = ticket?.submission;
  if (!submission || submission.integratedAt) return [];
  return Array.isArray(submission.admittedScope) ? submission.admittedScope : [];
}
function executionScope(slug, ticket) {
  const dispatch2 = ticket?.dispatch;
  const bound = dispatch2 && !dispatch2.terminalAt ? dispatch2.declaredFiles : null;
  if (Array.isArray(bound) && bound.length) {
    const granted = Array.isArray(ticket?.scopeResolution?.granted) ? ticket.scopeResolution.granted : [];
    return Array.from(/* @__PURE__ */ new Set([...bound, ...effectiveScope(slug, { files: granted })]));
  }
  const submitted = submittedScope(ticket);
  if (submitted.length) return Array.from(/* @__PURE__ */ new Set([...effectiveScope(slug, ticket), ...submitted]));
  return effectiveScope(slug, ticket);
}
let projectsLayer;
function ensureProject(...args) {
  return projectsLayer.ensureProject(...args);
}
function readMeta(...args) {
  return projectsLayer.readMeta(...args);
}
function metaLockPath(...args) {
  return projectsLayer.metaLockPath(...args);
}
function withMetaLock(...args) {
  return projectsLayer.withMetaLock(...args);
}
function nextSeq(...args) {
  return projectsLayer.nextSeq(...args);
}
function nextStorySeq(...args) {
  return projectsLayer.nextStorySeq(...args);
}
function setProjectNotify(...args) {
  return projectsLayer.setProjectNotify(...args);
}
function setProjectRouting(...args) {
  return projectsLayer.setProjectRouting(...args);
}
function projectRoutingEnabled(...args) {
  return projectsLayer.projectRoutingEnabled(...args);
}
function archiveProject(...args) {
  return projectsLayer.archiveProject(...args);
}
function unarchiveProject(...args) {
  return projectsLayer.unarchiveProject(...args);
}
function deleteProjectExact(...args) {
  return projectsLayer.deleteProjectExact(...args);
}
function listProjects(...args) {
  return projectsLayer.listProjects(...args);
}
function findProject(...args) {
  return projectsLayer.findProject(...args);
}
function mergeProject(...args) {
  return projectsLayer.mergeProject(...args);
}
const FILESYSTEM_SNAPSHOT_ADAPTER = "filesystem-snapshot";
const GIT_SOURCE_REVISION_ADAPTER = "git";
const SOURCE_REVISION_SNAPSHOTS_MAX = 256;
function sourceRevisionAdapterForPath(projectPath) {
  let directory = path.resolve(projectPath);
  for (; ; ) {
    if (fs.existsSync(path.join(directory, ".git"))) return GIT_SOURCE_REVISION_ADAPTER;
    const parent = path.dirname(directory);
    if (parent === directory) return FILESYSTEM_SNAPSHOT_ADAPTER;
    directory = parent;
  }
}
function sourceRevisionSnapshots(meta) {
  return Array.isArray(meta?.sourceRevisionSnapshots) ? meta.sourceRevisionSnapshots.filter((snapshot) => snapshot?.source === FILESYSTEM_SNAPSHOT_ADAPTER && typeof snapshot.value === "string") : [];
}
function persistFilesystemSnapshot(slug, revision) {
  return withMetaLock(slug, () => {
    const meta = readMeta(slug);
    if (!meta || meta.sourceRevisionAdapter !== FILESYSTEM_SNAPSHOT_ADAPTER) {
      throw new Error(`source revision adapter "${FILESYSTEM_SNAPSHOT_ADAPTER}" is not configured for project ${slug}.`);
    }
    const snapshots = sourceRevisionSnapshots(meta);
    if (!snapshots.some((snapshot) => snapshot.value === revision.value)) {
      snapshots.push(revision);
      meta.sourceRevisionSnapshots = snapshots.slice(-SOURCE_REVISION_SNAPSHOTS_MAX);
      putProject(slug, meta);
    }
    return revision;
  });
}
function filesystemSnapshotBaseline(slug, observedAt) {
  const meta = readMeta(slug);
  const revision = filesystemSnapshotRevision(String(meta?.path || ""), observedAt);
  if (!revision) {
    throw new Error(`project registration refused: the configured ${FILESYSTEM_SNAPSHOT_ADAPTER} adapter cannot snapshot ${String(meta?.path || slug)}.`);
  }
  return persistFilesystemSnapshot(slug, revision);
}
function dispatchBaselineForProject(slug, ticket, observedAt, baseCommit, nonRepoOutput) {
  const project = readMeta(slug);
  const revision = project?.sourceRevisionAdapter === FILESYSTEM_SNAPSHOT_ADAPTER ? filesystemSnapshotBaseline(slug, observedAt) : Object.freeze({
    source: nonRepoOutput ? "project-snapshot" : "git",
    value: String(baseCommit || ticket.id || ticket.ref),
    observedAt
  });
  return Object.freeze({ revision, purpose: "dispatch" });
}
function sourceRevisionAdapterFacts(slug, candidate, baseline) {
  const meta = readMeta(slug);
  if (meta?.sourceRevisionAdapter !== FILESYSTEM_SNAPSHOT_ADAPTER) {
    return resolveSourceRevisionAdapterFacts(slug, candidate, baseline);
  }
  const persistedCapability = filesystemSnapshotCapability(String(meta.path), (pinnedBaseline) => sourceRevisionSnapshots(readMeta(slug)).some((snapshot) => snapshot.source === pinnedBaseline.revision.source && snapshot.value === pinnedBaseline.revision.value));
  const facts = resolveSourceRevisionAdapterFacts(slug, candidate, baseline, persistedCapability);
  if (facts?.baseline?.candidateExists) persistFilesystemSnapshot(slug, facts.candidate);
  return facts;
}
let warningsLayer;
let DISPATCH_DESCRIPTION_MIN;
function executorText(...args) {
  return warningsLayer.executorText(...args);
}
function manualVerify(...args) {
  return warningsLayer.manualVerify(...args);
}
const VERIFY_ORACLE_KINDS = VERIFICATION_KINDS;
function normalizeVerifyOracleKind(...args) {
  return warningsLayer.normalizeVerifyOracleKind(...args);
}
function attestationErrors(...args) {
  return warningsLayer.attestationErrors(...args);
}
function verifyOracleErrors(...args) {
  return warningsLayer.verifyOracleErrors(...args);
}
function requireVerifyOracle(...args) {
  return warningsLayer.requireVerifyOracle(...args);
}
function verifyCommandErrors(...args) {
  return warningsLayer.verifyCommandErrors(...args);
}
function verifyCommandError(...args) {
  return warningsLayer.verifyCommandError(...args);
}
function requireVerifyCommand(...args) {
  warningsLayer.requireVerifyCommand(...args);
  const command = String(args[0] || "").trim();
  const pluginDirectoryChanges = command.match(/(?:^|[;&]{1,2})\s*cd\s+plugins\/[^\s;&]+/g) || [];
  if (pluginDirectoryChanges.length > 1) {
    throw new Error("multi-plugin verify commands must use one subshell per plugin joined with &&, for example: (cd plugins/a && npm test) && (cd plugins/b && npm test)");
  }
}
function ticketReferenceWarnings(...args) {
  return warningsLayer.ticketReferenceWarnings(...args);
}
function ticketPrescribesFix(...args) {
  return warningsLayer.ticketPrescribesFix(...args);
}
function ticketCategoryWarnings(...args) {
  return warningsLayer.ticketCategoryWarnings(...args);
}
function readonlyCategoryWriteIntentWarning(...args) {
  return warningsLayer.readonlyCategoryWriteIntentWarning(...args);
}
function noDeclaredScopeWarning(...args) {
  return warningsLayer.noDeclaredScopeWarning(...args);
}
function readonlyBrowserReviewWarning(...args) {
  return warningsLayer.readonlyBrowserReviewWarning(...args);
}
function relativePathWithin(...args) {
  return warningsLayer.relativePathWithin(...args);
}
function packageRootForScope(...args) {
  return warningsLayer.packageRootForScope(...args);
}
function buildOutputDirectories(...args) {
  return warningsLayer.buildOutputDirectories(...args);
}
function packageBuildOutputs(...args) {
  return warningsLayer.packageBuildOutputs(...args);
}
function isTrackedBuildOutput(...args) {
  return warningsLayer.isTrackedBuildOutput(...args);
}
function scopeIncludesPath(...args) {
  return warningsLayer.scopeIncludesPath(...args);
}
function sourceBuildOutputWarnings(...args) {
  return warningsLayer.sourceBuildOutputWarnings(...args);
}
function verifyCommandWarning(...args) {
  return warningsLayer.verifyCommandWarning(...args);
}
function dispatchVerifyCommandError(...args) {
  return warningsLayer.dispatchVerifyCommandError(...args);
}
function dispatchDescriptionError(...args) {
  return warningsLayer.dispatchDescriptionError(...args);
}
function storyContractDriftWarnings(...args) {
  return warningsLayer.storyContractDriftWarnings(...args);
}
function crossTicketStateWarnings(...args) {
  return warningsLayer.crossTicketStateWarnings(...args);
}
function staleWorktreeCwdWarning(...args) {
  return warningsLayer.staleWorktreeCwdWarning(...args);
}
function dispatchUncertaintyWarnings(...args) {
  return warningsLayer.dispatchUncertaintyWarnings(...args);
}
function dispatchWarnings(ticket, slug) {
  const project = !slug && process.env.CLAUDE_PROJECT_DIR ? findProject(process.env.CLAUDE_PROJECT_DIR) : null;
  const board = slug || (project?.ok ? project.slug : null);
  const warnings = warningsLayer.dispatchWarnings(ticket, board);
  const priority = board && ticket?.ref ? priorityBypassNotice(ticket, readyTickets(board)) : null;
  const pinned = pinnedVerifierNotice(ticket);
  return [...priority ? [priority] : [], ...warnings, ...pinned ? [pinned] : []];
}
function dispatchHigherPriorityReady(ticket, slug) {
  return slug && ticket?.ref ? dispatchPriorityBypass(ticket, readyTickets(slug)) : [];
}
function dispatchDeclaredFiles(...args) {
  return warningsLayer.dispatchDeclaredFiles(...args);
}
function externalDeclaredFiles(...args) {
  return warningsLayer.externalDeclaredFiles(...args);
}
function nonRepoExternalOutput(...args) {
  return warningsLayer.nonRepoExternalOutput(...args);
}
function fencedBlocks(...args) {
  return warningsLayer.fencedBlocks(...args);
}
function diffShapedBlock(...args) {
  return warningsLayer.diffShapedBlock(...args);
}
function evidenceShapedBlock(...args) {
  return warningsLayer.evidenceShapedBlock(...args);
}
function embedsCompleteEdit(...args) {
  return warningsLayer.embedsCompleteEdit(...args);
}
function presolvedRoutingWarnings(...args) {
  return warningsLayer.presolvedRoutingWarnings(...args);
}
function scopeConsumerWarningDetails(...args) {
  return warningsLayer.scopeConsumerWarningDetails(...args);
}
function ticketPlanningWarnings(ticket, projectPath) {
  const project = projectPath ? findProject(projectPath) : null;
  return warningsLayer.ticketPlanningWarnings(ticket, projectPath, project?.ok ? project.slug : null);
}
function presentWarnings(...args) {
  return warningsLayer.presentWarnings(...args);
}
function normalizeReadonlyOverride(...args) {
  return warningsLayer.normalizeReadonlyOverride(...args);
}
function requestedReadonlyOverride(...args) {
  return warningsLayer.requestedReadonlyOverride(...args);
}
let dispatch;
function dispatchState(...args) {
  return dispatch.dispatchState(...args);
}
function activeDispatchRoute(...args) {
  return dispatch.activeDispatchRoute(...args);
}
function refreshPreparedDispatches(...args) {
  return dispatch.refreshPreparedDispatches(...args);
}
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
  applyDerivedRouting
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
  dispatchState
});
const AGENT_DESCRIPTION_MAX_LENGTH = 120;
const ARTIFACT_BASELINE_MAX_PATHS = 500;
const WORKTREE_SETUP_MAX_LENGTH = 1e3;
const SHARED_TREE_ARTIFACT_MARKER = "Shared-tree artifact mode: leave the generated map as working-tree output; verify, comment, and close with done. Do not commit, submit, push, or edit source.";
const CONTROL_PLANE_COMPLETION = /* @__PURE__ */ Symbol("sidequest.control-plane-completion");
const DELIVERY_MODES = ["merge", "replay", "apply"];
const DEFAULT_INTEGRATION_VERIFY_TIMEOUT_MS = 10 * 60 * 1e3;
const MAX_INTEGRATION_VERIFY_TIMEOUT_MS = 60 * 60 * 1e3;
const INTEGRATION_VERIFY_OUTPUT_TAIL_BYTES = 8 * 1024;
const EXECUTOR_ANCHORS_MAX = 4e3;
const EXECUTOR_VERIFY_MAX = 1e3;
const MANUAL_VERIFY_PREFIX = "manual:";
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
  setDispatchPlanObserver
} = dispatch = createDispatch({
  ARTIFACT_BASELINE_MAX_PATHS,
  parkHeldOnTurnEnd: (...args) => parkHeldOnTurnEnd(...args),
  detachUnsentPark: (...args) => detachUnsentPark(...args),
  normalizeCategoryId: (...args) => normalizeCategoryId(...args),
  projectRoutingEnabled,
  routingDisabledMessage,
  getTicket,
  dispatchLaunchName,
  nextDispatchLaunchSeq,
  integrationTargetCommit,
  spawnDescription,
  claudeQuotaFailure: (...args) => claudeQuotaFailure(...args),
  canonicalPath,
  checkoutInstanceIdentity,
  checkoutLayout,
  createWorktreeLease,
  worktreeResumeDecision,
  isCanonicalRegisteredWorktree,
  classifyDispatchFailure: (...args) => classifyDispatchFailure(...args),
  terminalAgentFailure: (...args) => terminalAgentFailure(...args),
  SHARED_TREE_ARTIFACT_MARKER,
  assertDispatchTransport,
  assertSidequestInstall,
  checkSidequestInstall,
  prepareAttempt,
  transitionAttempt,
  attemptDiagnostic,
  ensurePythonIoEncoding,
  localAheadOfUpstreamWarning,
  availableRoute: (...args) => availableRoute(...args),
  boardConfig,
  claimIdleMs: () => claimIdleMs(),
  claimReclaimable: (...args) => claimReclaimable(...args),
  claimVerification: (...args) => claimVerification(...args),
  commitScope,
  crypto,
  database,
  db,
  dispatchReadOnly: (...args) => dispatchReadOnly(...args),
  dispatchBaselineForProject,
  dispatchVerifyCommandError: (...args) => dispatchVerifyCommandError(...args),
  dispatchRouteRefusal: (...args) => dispatchRouteRefusal(...args),
  dispatchRouteState: (...args) => dispatchRouteState(...args),
  effectiveScope: (...args) => effectiveScope(...args),
  execFileSync,
  execProjection: (...args) => execProjection(...args),
  fs,
  getCategory: (...args) => getCategory(...args),
  getStory: (...args) => getStory(...args),
  homeRoot: () => resolveSidequestHome(),
  integrationTarget,
  hasOriginRemote,
  pendingSubmission: pendingSubmissionForTickets,
  agentWorktreePath,
  agentWorktreeCandidates,
  resolvedAgentWorktree,
  reclaimUnclaimedDispatchWorktree,
  legacyCategoryForComplexity: (...args) => legacyCategoryForComplexity(...args),
  listProjects,
  listTickets,
  nonRepoExternalOutput,
  normalizeArtifactRoots: (...args) => normalizeArtifactRoots(...args),
  normalizeFiles: (...args) => normalizeFiles(...args),
  normalizeRoute: (...args) => normalizeRoute(...args),
  normalizeWorktreeIsolation,
  path,
  preparedDispatchTtlMs: (...args) => preparedDispatchTtlMs(...args),
  putTicket,
  readMeta,
  releaseTerminalClaim,
  resolveCategoryFallback: (...args) => resolveCategoryFallback(...args),
  resolveTicketRoute: (...args) => resolveTicketRoute(...args),
  resolveCategoryRoute: (...args) => resolveCategoryRoute(...args),
  resolveExec: (...args) => resolveExec(...args),
  stableExecutorName,
  staleWorktreeCwdWarning: (...args) => staleWorktreeCwdWarning(...args),
  storyExecutionContract: (...args) => storyExecutionContract(...args),
  ticketCategory: (...args) => ticketCategory(...args),
  ticketStorageRow,
  transaction: (...args) => transaction(...args),
  withTicketFileLock: (...args) => withTicketFileLock(...args),
  withTicketLock: (...args) => withTicketLock(...args),
  withTicketLocks: (...args) => withTicketLocks(...args)
});
function descriptionField(...candidates) {
  for (const candidate of candidates) {
    const value = String(candidate == null ? "" : candidate).replace(/[\s\[\]]+/g, " ").trim();
    if (value) return value;
  }
  return "";
}
function spawnDescription(ticket, resolved) {
  const title = String(ticket && ticket.title || "Sidequest ticket").replace(/\[sidequest-route model=[a-z0-9][a-z0-9.-]{0,63} effort=(?:low|medium|high|xhigh|max)\]/gi, " ").replace(/\s+/g, " ").trim() || "Sidequest ticket";
  const model = descriptionField(resolved && resolved.runsLabel, resolved && resolved.runsModel, ticket && ticket.model) || "unrouted";
  const effort = descriptionField(ticket && ticket.effort, resolved && resolved.effort) || "unset";
  const prefix = `${model}, ${effort} · `;
  const maxTitleLength = Math.max(1, AGENT_DESCRIPTION_MAX_LENGTH - prefix.length);
  return `${prefix}${title.slice(0, maxTitleLength).trimEnd()}`.slice(0, AGENT_DESCRIPTION_MAX_LENGTH);
}
function nextDispatchLaunchSeq(state) {
  if (!state) return 1;
  const current = Number.isInteger(state.launchSeq) && state.launchSeq > 0 ? state.launchSeq : 1;
  return state.launchedAt ? current + 1 : current;
}
const { homeRoot, projectsRoot, serverFile, normalizeForHash, slugify, mainWorktreeRoot, nearestRepoRoot, projectDir, ticketsDir, assetsDir } = createPaths({ fs, os, path, crypto });
function sessionProjectRoot() {
  return nearestRepoRoot(process.env.CLAUDE_PROJECT_DIR || process.cwd());
}
const dbByHome = /* @__PURE__ */ new Map();
const transactionDepth = /* @__PURE__ */ new WeakMap();
function withinTransaction(handle, fn) {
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
  withTicketLocks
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
  }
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
  setReminder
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
  writeGlobal
});
function isTestSidePath(file) {
  const normalized = String(file || "").replace(/\\/g, "/").toLowerCase();
  return /(^|\/)(?:test|tests|__tests__)(?:\/|$)/.test(normalized) || /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/.test(normalized);
}
function isReleaseMetadataPath(file) {
  const normalized = String(file || "").replace(/\\/g, "/");
  return /^\.release\/unreleased\/[^/]+\.md$/.test(normalized);
}
function isNegativeControlSubjectPath(file) {
  return !isTestSidePath(file) && !isReleaseMetadataPath(file);
}
const NEGATIVE_CONTROL_CLAUSE_BOUNDARY = /[.;:!?](?=\s|$)|[()[\]—–]|\s-\s|(?<![\w-])(?:but|however|although|though|whereas|because|since|due\s+to|caused\s+by|which|so|then)(?![\w-])/gi;
const NEGATIVE_CONTROL_NEGATION_CUE = /(?<![\w-])(?:none|no|not|never|without|neither|nor|rather\s+than|instead\s+of)(?![\w-])|n['’]?t(?![\w-])/i;
function negativeControlFailureKindNegated(text, matchIndex) {
  const preceding = text.slice(0, matchIndex);
  let clauseStart = 0;
  for (const boundary of preceding.matchAll(NEGATIVE_CONTROL_CLAUSE_BOUNDARY)) clauseStart = (boundary.index || 0) + boundary[0].length;
  return NEGATIVE_CONTROL_NEGATION_CUE.test(preceding.slice(clauseStart));
}
function negativeControlReportsFailureKind(text, pattern) {
  for (const match of text.matchAll(pattern)) {
    if (!negativeControlFailureKindNegated(text, match.index || 0)) return true;
  }
  return false;
}
function negativeControlFailureKind(markerLine) {
  const text = String(markerLine || "");
  if (negativeControlReportsFailureKind(text, /\bimport\s*error\b/gi)) return "import_error";
  if (negativeControlReportsFailureKind(text, /\bcollection\s+(?:error|failed|failure)\b/gi)) return "collection_error";
  return "";
}
function unescapeJsStringLiteral(raw) {
  return String(raw || "").replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (whole, esc) => {
    if (esc[0] === "u") {
      const hex = esc[1] === "{" ? esc.slice(2, -1) : esc.slice(1);
      const code = parseInt(hex, 16);
      return Number.isNaN(code) ? whole : String.fromCodePoint(code);
    }
    if (esc[0] === "x") {
      const code = parseInt(esc.slice(1), 16);
      return Number.isNaN(code) ? whole : String.fromCharCode(code);
    }
    const known = { n: "\n", t: "	", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };
    if (esc.length === 1 && Object.prototype.hasOwnProperty.call(known, esc)) return known[esc] ?? esc;
    return esc;
  });
}
const CALL_STYLE_TEST_EXTENSIONS = /* @__PURE__ */ new Set([".js", ".cjs", ".mjs", ".jsx", ".ts", ".cts", ".mts", ".tsx", ".dart"]);
const PYTHON_TEST_EXTENSIONS = /* @__PURE__ */ new Set([".py"]);
const CALL_STYLE_TEST_DEFINITION = /(?<![/)\]][a-z]*\.)\b(?:test|it|specify)(?:\.(?:only|skip|todo))?\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/;
const PYTHON_TEST_DEFINITION = /\bdef\s+(test_[A-Za-z0-9_]+)/;
function testDefinitionName(line, extension) {
  if (CALL_STYLE_TEST_EXTENSIONS.has(extension)) {
    const match = line.match(CALL_STYLE_TEST_DEFINITION);
    return match ? unescapeJsStringLiteral(match[2] ?? "") : "";
  }
  if (PYTHON_TEST_EXTENSIONS.has(extension)) return line.match(PYTHON_TEST_DEFINITION)?.[1] || "";
  return "";
}
function matchingCallParen(source, openIndex) {
  let depth = 0;
  let braceDepth = 0;
  let inTemplate = false;
  const interpolations = [];
  let index = openIndex;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (inTemplate) {
      if (char === "`") inTemplate = false;
      else if (char === "$" && next === "{") {
        interpolations.push(braceDepth);
        inTemplate = false;
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      index += 1;
      while (index < source.length && source[index] !== char && source[index] !== "\n") index += source[index] === "\\" ? 2 : 1;
      index += 1;
      continue;
    }
    if (char === "`") {
      inTemplate = true;
    } else if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      index = end === -1 ? source.length : end;
      continue;
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    } else if (char === "{") {
      braceDepth += 1;
    } else if (char === "}") {
      if (interpolations.length && interpolations.at(-1) === braceDepth) {
        interpolations.pop();
        inTemplate = true;
      } else {
        braceDepth -= 1;
      }
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return -1;
}
function testDefinitionSpans(source, extension) {
  const lines = source.split(/\r?\n/);
  const lineStarts = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  const lineOfOffset = (target) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if ((lineStarts[mid] ?? 0) <= target) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
  const normalized = lines.join("\n");
  const spans = [];
  lines.forEach((line, index) => {
    const name = testDefinitionName(line, extension);
    if (!name) return;
    const start = index + 1;
    let end = 0;
    if (CALL_STYLE_TEST_EXTENSIONS.has(extension)) {
      const match = line.match(CALL_STYLE_TEST_DEFINITION);
      const openIndex = (lineStarts[index] ?? 0) + (match?.index ?? 0) + (match?.[0].indexOf("(") ?? 0);
      const closeIndex = matchingCallParen(normalized, openIndex);
      if (closeIndex !== -1) end = lineOfOffset(closeIndex);
    } else {
      const indent = (line.match(/^\s*/)?.[0] ?? "").length;
      end = start;
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const body = lines[cursor] ?? "";
        if (!body.trim()) continue;
        if ((body.match(/^\s*/)?.[0] ?? "").length <= indent) break;
        end = cursor + 1;
      }
    }
    spans.push({ start, end, name });
  });
  spans.forEach((span, index) => {
    if (span.end) return;
    const following = spans.slice(index + 1).find((entry) => entry.start > span.start);
    span.end = following ? following.start - 1 : lines.length;
  });
  return spans;
}
function innermostTestSpan(spans, ...lines) {
  return spans.filter((span) => lines.every((line) => span.start <= line && line <= span.end)).reduce((best, span) => !best || span.start > best.start ? span : best, null);
}
function changedTestNames(delta, changedPaths) {
  if (!delta?.workspace) return [];
  const names = /* @__PURE__ */ new Set();
  for (const file of changedPaths || []) {
    if (!isTestSidePath(file)) continue;
    const extension = path.extname(String(file)).toLowerCase();
    if (!CALL_STYLE_TEST_EXTENSIONS.has(extension) && !PYTHON_TEST_EXTENSIONS.has(extension)) continue;
    let source = "";
    let diff = "";
    try {
      source = fs.readFileSync(path.join(delta.workspace.root, file), "utf8");
    } catch (_) {
      continue;
    }
    try {
      diff = execFileSync("git", ["diff", "--no-ext-diff", "--unified=0", delta.workspace.base, "--", file], {
        cwd: delta.workspace.root,
        encoding: "utf8",
        windowsHide: true
      });
    } catch (_) {
      continue;
    }
    const spans = testDefinitionSpans(source, extension);
    try {
      execFileSync("git", ["cat-file", "-e", `${delta.workspace.base}:${file}`], {
        cwd: delta.workspace.root,
        stdio: "ignore",
        windowsHide: true
      });
    } catch (_) {
      for (const span of spans) names.add(span.name);
      continue;
    }
    let newLine = 0;
    for (const line of diff.split(/\r?\n/)) {
      const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (hunk) {
        newLine = Number(hunk[1]);
        if (hunk[2] === "0") {
          const span = innermostTestSpan(spans, newLine, newLine + 1);
          if (span) names.add(span.name);
        }
        continue;
      }
      if (line.startsWith("+") && !line.startsWith("+++")) {
        const addedName = testDefinitionName(line.slice(1), extension);
        if (addedName) names.add(addedName);
        const span = innermostTestSpan(spans, newLine);
        if (span) names.add(span.name);
        newLine += 1;
        continue;
      }
      if (line.startsWith(" ")) newLine += 1;
    }
  }
  return Array.from(names);
}
function normalizedNegativeControlTestName(name) {
  return String(name || "").replace(/\s+/g, " ").trim().toLowerCase();
}
function negativeControlTemplatePattern(normalizedName) {
  if (!normalizedName.includes("${")) return null;
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let source = "";
  let literal = "";
  let placeholders = 0;
  let index = 0;
  while (index < normalizedName.length) {
    if (normalizedName.startsWith("${", index)) {
      let depth = 1;
      let cursor = index + 2;
      while (cursor < normalizedName.length && depth > 0) {
        if (normalizedName[cursor] === "{") depth += 1;
        else if (normalizedName[cursor] === "}") depth -= 1;
        cursor += 1;
      }
      if (depth === 0) {
        source += `${escape(literal)}[\\s\\S]*?`;
        literal = "";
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
function negativeControlTestReport(comments, expectedTestNames = []) {
  const markerLines = comments.flatMap((comment) => String(comment?.body || "").split(/\r?\n/).map((line) => line.trim()).filter((line) => /^\[sidequest:negative-control-test\]\s+/i.test(line)));
  const reportedNames = markerLines.map((line) => line.match(/^\[sidequest:negative-control-test\]\s+(?:failed|unaffected)\s+(.+)$/i)?.[1] || "").map(normalizedNegativeControlTestName).filter(Boolean);
  const unreported = expectedTestNames.filter((expectedName) => {
    const normalizedExpectedName = normalizedNegativeControlTestName(expectedName);
    const template = negativeControlTemplatePattern(normalizedExpectedName);
    return !reportedNames.some((reportedName) => reportedName.includes(normalizedExpectedName) || normalizedExpectedName.includes(reportedName) || Boolean(template?.test(reportedName)));
  });
  return { markerLines, unreported };
}
function negativeControlMarkerProblems(markerLine) {
  const fields = markerLine.replace(/^\[sidequest:negative-control\]\s*/, "");
  const problems = [];
  const targetMatch = fields.match(/(?:^|\s)target=/);
  const assertionMatch = fields.match(/(?:^|[\s;])assertion=/);
  const assertionAt = assertionMatch ? (assertionMatch.index || 0) + assertionMatch[0].indexOf("assertion=") : -1;
  if (!targetMatch) problems.push("the target= field is missing; begin with target=<broken file:line or behavior>");
  else if (!fields.startsWith("target=")) problems.push("target= must come first, right after [sidequest:negative-control]");
  if (assertionAt === -1) {
    problems.push("the assertion= field is missing; add assertion=<named assertion> after the target field");
  } else if (targetMatch) {
    const beforeAssertion = fields.slice(0, assertionAt);
    if (!/;\s*$/.test(beforeAssertion)) problems.push('a ";" must separate the target field from assertion=');
    else if (!beforeAssertion.slice(beforeAssertion.indexOf("target=") + "target=".length).replace(/;\s*$/, "").trim()) problems.push("the target= field is empty");
  }
  const counts = Array.from(fields.matchAll(/(?:^|\s)failed=(\S*)/g));
  const count = counts.at(-1);
  if (!count) {
    problems.push("the failed=<n> count is missing; end the fields with <command> failed=<n>");
  } else {
    if (!/^\d+/.test(count[1] || "")) problems.push(`failed= must be followed by a whole number, got "failed=${count[1] || ""}"`);
    if (assertionAt !== -1) {
      const assertionAndCommand = fields.slice(assertionAt + "assertion=".length, count.index || 0);
      const lastSeparator = assertionAndCommand.lastIndexOf(";");
      if (lastSeparator === -1) {
        problems.push('a ";" must separate the assertion field from <command> failed=<n>');
      } else {
        if (!assertionAndCommand.slice(0, lastSeparator).trim()) problems.push("the assertion= field is empty");
        if (!assertionAndCommand.slice(lastSeparator + 1).trim()) problems.push("the <command> before failed=<n> is missing");
      }
    }
  }
  return problems;
}
function negativeControlProblemSentence(result) {
  const problems = Array.isArray(result?.problems) ? result.problems : [];
  if (!problems.length) return "";
  return ` Found "${result.markerLine}": ${problems.join("; ")}.`;
}
function negativeControlResult(ticket, expectedTestNames = []) {
  const claimHolder = String(ticket?.claim?.by || "").trim();
  if (!claimHolder) return { kind: "missing" };
  const comments = Array.isArray(ticket.comments) ? ticket.comments : [];
  let otherControlAuthor = "";
  let malformedMarkerLine = "";
  for (const comment of comments.slice().reverse()) {
    const body = String(comment.body || "").trim();
    const markerLine = body.split(/\r?\n/).map((line) => line.trim()).find((line) => line.startsWith("[sidequest:negative-control]"));
    if (comment?.by !== claimHolder) {
      if (!otherControlAuthor && markerLine) otherControlAuthor = String(comment?.by || "unknown");
      continue;
    }
    if (!markerLine) continue;
    const waived = markerLine.match(/^\[sidequest:negative-control\]\s+waived(?:\s*:\s*|\s+)(.+)/);
    const waiverReason = waived?.[1]?.trim();
    if (waiverReason) return waiverReason.length >= 20 ? { kind: "waived" } : { kind: "short_waiver" };
    const failed = markerLine.match(/^\[sidequest:negative-control\]\s+target=(.+);\s*assertion=(.+);\s*(.+?)\s+failed=(\d+)/);
    if (failed) {
      if (!failed[1]?.trim() || !failed[2]?.trim()) return { kind: "missing_target_or_assertion", markerLine, problems: negativeControlMarkerProblems(markerLine) };
      if (Number(failed[4]) === 0) return { kind: "zero_failures" };
      const failureKind = negativeControlFailureKind(markerLine);
      if (failureKind) return { kind: failureKind };
      const testReport = negativeControlTestReport(comments.filter((comment2) => comment2.by === claimHolder), expectedTestNames);
      return testReport.unreported.length ? { kind: "unreported_tests", tests: testReport.unreported, markerLines: testReport.markerLines } : { kind: "failed" };
    }
    if (/^\[sidequest:negative-control\]\s+.+?\s+failed=\d+/.test(markerLine)) return { kind: "missing_target_or_assertion", markerLine, problems: negativeControlMarkerProblems(markerLine) };
    if (!malformedMarkerLine) malformedMarkerLine = markerLine;
  }
  if (malformedMarkerLine) return { kind: "malformed_marker", markerLine: malformedMarkerLine, problems: negativeControlMarkerProblems(malformedMarkerLine) };
  return otherControlAuthor ? { kind: "wrong_author", by: otherControlAuthor } : { kind: "missing" };
}
function negativeControlRefusal(ticket, result) {
  const recipe = negativeControlRecoveryGuidance();
  if (result.kind === "import_error" || result.kind === "collection_error") {
    const failure = result.kind === "import_error" ? "an ImportError" : "a collection error";
    return {
      ok: false,
      reason: `negative_control_${result.kind}`,
      message: `${ticket.ref} completion refused: the recorded negative control failed with ${failure}. ${recipe}`
    };
  }
  if (result.kind === "missing_target_or_assertion") {
    return {
      ok: false,
      reason: "negative_control_evidence_required",
      message: `${ticket.ref} completion refused: the negative control must name the broken target and the assertion that failed.${negativeControlProblemSentence(result)} ${recipe}`
    };
  }
  if (result.kind === "zero_failures") {
    return {
      ok: false,
      reason: "negative_control_zero_failures",
      message: `${ticket.ref} completion refused: failed=0 means tests passed against the pre-change code and do not test the change. ${recipe}`
    };
  }
  if (result.kind === "unreported_tests") {
    return {
      ok: false,
      reason: "negative_control_test_required",
      message: `${ticket.ref} completion refused: the negative control did not report these added or modified tests: ${result.tests.map((name) => JSON.stringify(name)).join(", ")}. Each quoted value is one exact test name; report it without the quotes.${result.tests.some((name) => negativeControlTemplatePattern(normalizedNegativeControlTestName(name))) ? " A name with a ${...} placeholder is a template literal: report the runtime name the test runner printed, and any text fits each placeholder." : ""} Claim-holder test markers found: ${(result.markerLines || []).map((line) => `"${line}"`).join(", ") || "none"}. ${recipe}`
    };
  }
  if (result.kind === "short_waiver") {
    return {
      ok: false,
      reason: "negative_control_waiver_too_short",
      message: `${ticket.ref} completion refused: a negative-control waiver needs a reason of at least 20 characters. ${recipe}`
    };
  }
  if (result.kind === "malformed_marker") {
    return {
      ok: false,
      reason: "negative_control_required",
      message: `${ticket.ref} completion refused: found negative-control marker line "${result.markerLine}", but the number was not where it was expected${result.problems?.length ? `: ${result.problems.join("; ")}` : ""}. ${recipe}`
    };
  }
  if (result.kind === "wrong_author") {
    return {
      ok: false,
      reason: "negative_control_required",
      message: `${ticket.ref} completion refused: a negative control was recorded by "${result.by}", but the current claim holder is "${ticket.claim.by}". ${recipe}`
    };
  }
  return {
    ok: false,
    reason: "negative_control_required",
    message: `${ticket.ref} completion refused: changed scoped paths include both test-side and non-test-side files (release fragments under .release/unreleased/ do not count as non-test), but the claim holder has not recorded a negative control. ${recipe}`
  };
}
function foreignCommitPaths(slug, ticket, root) {
  const state = dispatchState(ticket);
  if (state && state.sharedTree === false) return { paths: [], owners: {} };
  const owners = /* @__PURE__ */ new Map();
  const note = (file, owner) => {
    if (!owners.has(file)) owners.set(file, /* @__PURE__ */ new Set());
    owners.get(file).add(owner);
  };
  const projectPath = readMeta(slug)?.path || "";
  const treeKey = (value) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const sameTree = !root || !projectPath || treeKey(projectPath) === treeKey(root);
  let changed = [];
  let inherited = [];
  try {
    if (sameTree) {
      const observed = postDispatchWorkingState(slug, state);
      changed = observed.working;
      inherited = observed.preExisting;
    } else {
      changed = commitScope.workingPaths(root);
    }
  } catch (_) {
    return { paths: [], owners: {} };
  }
  for (const file of inherited) note(file, "pre-existing since dispatch base");
  const exact = new Set(executionScope(slug, ticket).map((scope) => commitScope.scopeKey(scope)));
  const widened = changed.filter((file) => !exact.has(commitScope.scopeKey(file)));
  if (widened.length) {
    let siblings = [];
    try {
      siblings = listActive(slug).filter((other) => other?.claim && other.ref !== ticket?.ref);
    } catch (_) {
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
    owners: Object.fromEntries(Array.from(owners.entries()).map(([file, refs]) => [file, Array.from(refs).sort()]))
  };
}
function foreignCommitPathsMessage(foreign) {
  const owners = foreign?.owners || {};
  return Object.keys(owners).sort().map((file) => `${file} (${(owners[file] || []).join(", ")})`).join("; ");
}
function completionScope(slug, ticket) {
  const relatedFragments = Array.isArray(ticket?.links) ? ticket.links.flatMap((link) => {
    if (link?.type !== "related") return [];
    const source = getTicket(slug, link.ref);
    if (source?.submission?.review?.outcome !== "rejected") return [];
    const fragment = commitScope.ticketReleaseFragment(source.ref);
    return fragment ? [fragment] : [];
  }) : [];
  return [.../* @__PURE__ */ new Set([...executionScope(slug, ticket), ...relatedFragments])];
}
function completionTreeCheck(slug, ticket, opts) {
  const state = dispatchState(ticket);
  if (!state || state.readonly === true || state.nonRepoOutput === true) return { ok: true, applicable: false };
  const declaredFiles = completionScope(slug, ticket);
  if (!declaredFiles.length) return { ok: true, applicable: false };
  const delta = dispatchDelta(slug, ticket);
  if (!delta.ok) return { ok: true, applicable: false, unavailable: true };
  const changedPaths = Array.from(/* @__PURE__ */ new Set([...delta.working, ...delta.committed])).filter((file) => commitScope.isInScope(file, declaredFiles)).sort();
  if (!changedPaths.length && opts?.explicitNoOp !== true) {
    return {
      ok: false,
      reason: "empty_declared_scope",
      declaredFiles,
      message: `${ticket.ref} completion refused: its declared write scope has an empty diff since dispatch base. Declared files: ${declaredFiles.join(", ")}. If this run intentionally made no repository change, report [sidequest:verify-complete] no-op: <evidence>; verification outcomes use [sidequest:verify-complete] <passed|failed_suite|toolchain_missing|could_not_run|timeout|manual|attestation|skipped|failed_check>: <evidence>.`
    };
  }
  if (changedPaths.some(isTestSidePath) && changedPaths.some(isNegativeControlSubjectPath)) {
    const negativeControl = negativeControlResult(ticket, changedTestNames(delta, changedPaths));
    if (negativeControl.kind !== "failed" && negativeControl.kind !== "waived") return negativeControlRefusal(ticket, negativeControl);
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
  touchClaimActivity
} = createClaims({
  completionTreeCheck,
  dispatchDelta,
  dispatchState,
  isolatedDispatchWorktreeMissing,
  getTicket,
  putTicket,
  withTicketLock,
  resumeHeldPark: (...args) => resumeHeldPark(...args)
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
  upperRef
} = createComments({
  crypto,
  getTicket,
  putTicket,
  queueEventNotification,
  recordClaimVerification,
  touchClaimActivity,
  verificationCompletionCheck,
  withTicketLock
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
  writeTicketPlan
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
  withTicketLock
});
function ticketStoryId(...args) {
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
  listActive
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
  getStory: (...args) => getStory(...args),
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
  transaction: (...args) => transaction(...args),
  normalizeVerifyOracleKind,
  saveAssetData,
  ticketLockPath,
  ticketStoryId,
  touchClaimActivity,
  upperRef,
  stripLinksTo,
  withTicketLock
});
function pendingSubmissionForTickets(...args) {
  return pendingSubmission(...args);
}
function checkpointProjectionForRead(...args) {
  return checkpointProjection(...args);
}
function oracleProjectionForRead(...args) {
  return oracleProjection(...args);
}
function submissionReadinessForRead(...args) {
  return submissionReadiness(...args);
}
const {
  briefTicket,
  listPayload,
  readyPayload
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
  submissionReadiness: submissionReadinessForRead
});
const {
  markLongRunFlagged,
  reconcileSession,
  registerWorker,
  sessionClaims,
  unregisterClaim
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
  writeGlobal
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
  submissionsPayload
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
  boundedExcerptForSubmission: (...args) => boundedExcerpt(...args),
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
  withTicketLock
});
let refreshingRoutingProfileSeeds = false;
const routingProfileSeedStates = /* @__PURE__ */ new Map();
function pinnedSeedGatewayModelSlugs(handle) {
  const slugs = [];
  for (const row of db.selectRows(handle, `
    SELECT entries.data AS data
    FROM routing_profile_entries entries
    JOIN routing_profiles profiles ON profiles.id = entries.profile_id
    WHERE profiles.source = 'seed' AND profiles.seed_revision IS NOT NULL
  `)) {
    let category;
    try {
      category = JSON.parse(row.data);
    } catch (_) {
      continue;
    }
    if (!category || typeof category !== "object") continue;
    for (const key of ["route", "fallback"]) {
      const model = category[key] && category[key].model;
      if (typeof model === "string" && model.trim()) slugs.push(model.trim().toLowerCase());
    }
  }
  return slugs;
}
function installedProviderSeedProfiles(handle) {
  const capabilities = /* @__PURE__ */ new Map();
  for (const model of discoverExternalModels()) {
    if (providerReadiness(model.provider)?.ready !== true) continue;
    capabilities.set(model.slug, model);
  }
  for (const model of starterGatewayCapabilitiesFor(pinnedSeedGatewayModelSlugs(handle))) {
    if (!capabilities.has(model.slug)) capabilities.set(model.slug, model);
  }
  return starterRoutingProfilesFor([...capabilities.values()]);
}
function refreshRoutingProfileSeeds(handle) {
  const pending = [];
  for (const seed of installedProviderSeedProfiles(handle)) {
    const profile = db.selectRow(handle, `
      SELECT id, seed_revision FROM routing_profiles WHERE source = 'seed' AND seed_key = ?
    `, [seed.id]);
    if (!profile || profile.seed_revision == null) continue;
    const existing = db.selectRows(handle, `
      SELECT category_id, data, position FROM routing_profile_entries
      WHERE profile_id = ? ORDER BY position, category_id
    `, [profile.id]);
    const matchesSeed = existing.length === seed.categories.length && existing.every((entry, position) => entry.category_id === seed.categories[position].id && entry.data === JSON.stringify(seed.categories[position]) && Number(entry.position) === position);
    if (Number(profile.seed_revision) >= ROUTING_PROFILE_SEED_REVISION && matchesSeed) continue;
    pending.push({ seed, profileId: profile.id });
  }
  if (!pending.length) return;
  withinTransaction(handle, () => {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const affected = /* @__PURE__ */ new Set();
    for (const { seed, profileId } of pending) {
      handle.prepare("DELETE FROM routing_profile_entries WHERE profile_id = ?").run(profileId);
      seed.categories.forEach((category, position) => {
        handle.prepare(`
          INSERT INTO routing_profile_entries (profile_id, category_id, data, position, updated_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(profileId, category.id, JSON.stringify(category), position, now);
      });
      handle.prepare(`
        UPDATE routing_profiles SET name = ?, description = ?, seed_revision = ?, revision = revision + 1, updated_at = ?
        WHERE id = ?
      `).run(seed.name, seed.description, ROUTING_PROFILE_SEED_REVISION, now, profileId);
      for (const row of handle.prepare("SELECT project FROM project_routing_profiles WHERE profile_id = ?").all(profileId)) {
        affected.add(String(row.project));
      }
    }
    refreshPreparedDispatches(handle, [...affected], null, { preservePrepared: true });
  });
  invalidateStoreCaches();
}
function unflaggedReadonlyCategory(data, readonlyIds, id) {
  let category;
  try {
    category = JSON.parse(data);
  } catch (_) {
    return null;
  }
  if (!category || typeof category !== "object" || Array.isArray(category)) return null;
  if (!readonlyIds.has(String(id === void 0 ? category.id : id)) || category.readonly !== void 0) return null;
  return category;
}
function readonlyCategorySeedsPending(handle, readonlyIds) {
  return db.selectRows(handle, "SELECT data FROM routing_profile_entries").some((row) => unflaggedReadonlyCategory(row.data, readonlyIds)) || db.selectRows(handle, "SELECT id, data FROM project_categories").some((row) => unflaggedReadonlyCategory(row.data, readonlyIds, row.id));
}
function refreshReadonlyCategorySeeds(handle) {
  const readonlyIds = /* @__PURE__ */ new Set([
    ...DEFAULT_CATEGORIES.filter((category) => category.readonly === true).map((category) => category.id),
    "hand-analysis"
  ]);
  if (!readonlyCategorySeedsPending(handle, readonlyIds)) return false;
  const affected = /* @__PURE__ */ new Set();
  let changed = false;
  withinTransaction(handle, () => {
    const updateProfileEntry = handle.prepare("UPDATE routing_profile_entries SET data = ?, updated_at = ? WHERE profile_id = ? AND category_id = ?");
    const updateProjectEntry = handle.prepare("UPDATE project_categories SET data = ? WHERE project = ? AND id = ?");
    const now = (/* @__PURE__ */ new Date()).toISOString();
    for (const row of handle.prepare("SELECT profile_id, category_id, data FROM routing_profile_entries").all()) {
      const category = unflaggedReadonlyCategory(row.data, readonlyIds);
      if (!category) continue;
      category.readonly = true;
      updateProfileEntry.run(JSON.stringify(category), now, row.profile_id, row.category_id);
      for (const project of handle.prepare("SELECT project FROM project_routing_profiles WHERE profile_id = ?").all(row.profile_id)) affected.add(String(project.project));
      changed = true;
    }
    for (const row of handle.prepare("SELECT project, id, data FROM project_categories").all()) {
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
const readonlySeedCheckedVersions = /* @__PURE__ */ new WeakMap();
let refreshingReadonlySeeds = false;
function refreshReadonlyCategorySeedsForDataVersion(handle) {
  if (refreshingReadonlySeeds || transactionDepth.get(handle)) return;
  const version = Number(db.selectRow(handle, "PRAGMA data_version")?.data_version) || 0;
  if (readonlySeedCheckedVersions.get(handle) === version) return;
  refreshingReadonlySeeds = true;
  try {
    const changed = refreshReadonlyCategorySeeds(handle);
    readonlySeedCheckedVersions.set(handle, version);
    if (changed) invalidateStoreCaches();
  } finally {
    refreshingReadonlySeeds = false;
  }
}
function refreshRoutingProfileSeedsForCatalogState(handle, root) {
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
function transaction(fn) {
  return withinTransaction(database(), fn);
}
function putProject(slug, meta) {
  putCachedRow(database(), "projects", { slug, data: meta });
}
function ticketStorageRow(slug, ticket) {
  const stored = Object.assign({}, ticket);
  if (stored.category && typeof stored.category === "object") stored.category = stored.categoryId || stored.category.id;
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
    data: stored
  };
}
function putTicket(slug, ticket) {
  putCachedRow(database(), "tickets", ticketStorageRow(slug, ticket));
  const project = readMeta(slug);
  telemetry.emitTicket({ slug, path: project && project.path }, applyDerivedRouting(Object.assign({}, ticket), { project: slug }));
}
function putStory(slug, story) {
  putCachedRow(database(), "stories", { id: story.id, project: slug, data: story });
}
function readGlobal(key, fallback) {
  const value = db.getRow(database(), "globals", key);
  return value == null ? fallback : value;
}
function writeGlobal(key, value) {
  putCachedRow(database(), "globals", { key, data: value });
}
function newTicketId() {
  const t = Date.now().toString(36);
  const r = crypto.randomBytes(4).toString("hex");
  return `tk_${t}_${r}`;
}
const VALID_STATUS = ["todo", "doing", "awaiting-user", "awaiting-oracle", "done"];
const VALID_PRIORITY = ["low", "normal", "high", "urgent"];
const STORY_PALETTE = ["#c2683f", "#3f8f8a", "#7a5ba8", "#7d8a3f", "#b45573", "#4a72a8", "#c19a3e", "#4f8f6a"];
const STORY_COLOR_NAMES = {
  terracotta: "#c2683f",
  teal: "#3f8f8a",
  violet: "#7a5ba8",
  olive: "#7d8a3f",
  rose: "#b45573",
  steel: "#4a72a8",
  amber: "#c19a3e",
  green: "#4f8f6a"
};
function parseStoryColor(input) {
  if (input == null) return null;
  const s = String(input).trim().toLowerCase();
  if (!s) return null;
  if (STORY_COLOR_NAMES[s]) return STORY_COLOR_NAMES[s];
  if (/^#?[0-9a-f]{6}$/.test(s)) return "#" + s.replace(/^#/, "");
  if (/^#?[0-9a-f]{3}$/.test(s)) {
    const h = s.replace(/^#/, "");
    return "#" + h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  }
  return null;
}
function autoStoryColor(index) {
  const n = STORY_PALETTE.length;
  return STORY_PALETTE[((index || 0) % n + n) % n];
}
configLayer = createConfig({ DEFAULT_INTEGRATION_VERIFY_TIMEOUT_MS, DELIVERY_MODES, execFileSync, fs, getProjectCategories, isTrackedBuildOutput: (...args) => warningsLayer?.isTrackedBuildOutput(...args), packageBuildOutputs: (...args) => warningsLayer?.packageBuildOutputs(...args) || [], packageRootForScope: (...args) => warningsLayer?.packageRootForScope(...args), path, projectRoutingProfile, readMeta, routingProfileEntries, MAX_INTEGRATION_VERIFY_TIMEOUT_MS, WORKTREE_SETUP_MAX_LENGTH, withMetaLock, putProject });
function parseTicketData(slug, data) {
  try {
    const ticket = typeof data === "string" ? JSON.parse(data) : data;
    return ticket && ticket.id ? applyDerivedRouting(normalizePreparedDispatch(ticket), { project: slug }) : null;
  } catch (_) {
    return null;
  }
}
function queryTickets(slug, opts = {}) {
  const statuses = opts.status == null ? [] : (Array.isArray(opts.status) ? opts.status : [opts.status]).map((status) => String(status).toLowerCase());
  const unfiltered = opts.archived == null && statuses.length === 0 && opts.limit == null && !opts.offset;
  const cache = residentCache();
  const cacheKey = `tickets:${slug}`;
  if (unfiltered) {
    const cached = cache.snapshots.get(cacheKey);
    if (cached) return cloneCached(cached);
  }
  const clauses = ["project = ?"];
  const parameters = [slug];
  if (opts.archived != null) {
    clauses.push("archived = ?");
    parameters.push(opts.archived ? 1 : 0);
  }
  if (statuses.length) {
    clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
    parameters.push(...statuses);
  }
  let sql = `SELECT data FROM tickets WHERE ${clauses.join(" AND ")} ORDER BY ord DESC`;
  if (opts.limit != null) {
    sql += " LIMIT ? OFFSET ?";
    parameters.push(Math.max(0, Math.floor(Number(opts.limit)) || 0), Math.max(0, Math.floor(Number(opts.offset)) || 0));
  }
  const tickets = db.selectRows(database(), sql, parameters).map((row) => parseTicketData(slug, row.data)).filter(Boolean);
  if (unfiltered) cache.snapshots.set(cacheKey, tickets);
  return cloneCached(tickets);
}
function countTickets(slug, opts = {}) {
  const statuses = opts.status == null ? [] : (Array.isArray(opts.status) ? opts.status : [opts.status]).map((status) => String(status).toLowerCase());
  const clauses = ["project = ?"];
  const parameters = [slug];
  if (opts.archived != null) {
    clauses.push("archived = ?");
    parameters.push(opts.archived ? 1 : 0);
  }
  if (statuses.length) {
    clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
    parameters.push(...statuses);
  }
  const row = db.selectRow(database(), `SELECT COUNT(*) AS count FROM tickets WHERE ${clauses.join(" AND ")}`, parameters);
  return Number(row && row.count) || 0;
}
function listTickets(slug) {
  return queryTickets(String(slug || ""));
}
function worktreeGcTickets() {
  return db.selectRows(database(), "SELECT project, data FROM tickets").map((row) => {
    const ticket = parseTicketData(row.project, row.data);
    return ticket ? Object.assign({}, ticket, {
      project: row.project,
      claimLive: Boolean(ticket.claim && ticket.claim.by && !claimReleaseVerdict(ticket))
    }) : null;
  }).filter(Boolean);
}
function worktreeGcProjects(currentSlug, limit = 3) {
  const projects = listProjects({ all: true }).filter((project) => project && project.slug && project.path);
  if (!projects.length || limit < 1) return [];
  const current = String(currentSlug || "");
  const focused = projects.find((project) => project.slug === current);
  const cursor = String(readGlobal("worktree-gc-project-cursor", "") || "");
  const start = Math.max(0, projects.findIndex((project) => project.slug === cursor) + 1) % projects.length;
  const ordered = Array.from({ length: projects.length }, (_, index) => projects[(start + index) % projects.length]);
  const selected = focused ? [focused, ...ordered.filter((project) => project.slug !== focused.slug)] : ordered;
  const result = selected.slice(0, Math.min(limit, projects.length));
  writeGlobal("worktree-gc-project-cursor", result[result.length - 1].slug);
  return result;
}
function worktreeGcCandidateCursor(slug) {
  return String(readGlobal(`worktree-gc-candidate-cursor:${String(slug || "")}`, "") || "");
}
function recordWorktreeGcCandidateCursor(slug, cursor) {
  const key = String(slug || "");
  if (!key) return;
  writeGlobal(`worktree-gc-candidate-cursor:${key}`, String(cursor || ""));
}
function listAllProjectTickets(archivedOnly = false) {
  const cache = residentCache();
  const cacheKey = `all-project-tickets:${archivedOnly ? "archived" : "active"}`;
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
  const tickets = rows.map((row) => {
    const ticket = parseTicketData(row.project, row.data);
    return ticket ? Object.assign({}, ticket, { project: row.project, projectName: row.project_name }) : null;
  }).filter(Boolean);
  cache.snapshots.set(cacheKey, tickets);
  return cloneCached(tickets);
}
function getTicket(slug, idOrRef) {
  const wanted = String(idOrRef);
  const row = db.selectRow(
    database(),
    "SELECT data FROM tickets WHERE project = ? AND (id = ? OR upper(ref) = upper(?)) LIMIT 1",
    [String(slug || ""), wanted, wanted]
  );
  return row ? parseTicketData(String(slug || ""), row.data) : null;
}
function liveClaimsForRef(ref) {
  const wanted = String(ref == null ? "" : ref).trim();
  if (!wanted) return [];
  const rows = db.selectRows(
    database(),
    "SELECT project, data FROM tickets WHERE upper(ref) = upper(?) AND archived = 0 AND claim_by IS NOT NULL AND claim_by <> ''",
    [wanted]
  );
  const claims = [];
  for (const row of rows) {
    const slug = String(row.project || "");
    let ticket;
    try {
      ticket = parseTicketData(slug, row.data);
    } catch (_) {
      continue;
    }
    if (!ticket || !ticket.claim || !ticket.claim.by) continue;
    claims.push({
      slug,
      ref: ticket.ref,
      by: String(ticket.claim.by),
      sessionId: String(dispatchState(ticket)?.sessionId || "").trim() || null
    });
  }
  return claims;
}
function coerceStatus(s, fallback) {
  s = String(s || "").toLowerCase();
  return VALID_STATUS.includes(s) ? s : fallback;
}
function requireStatus(s) {
  const status = String(s).toLowerCase();
  if (!VALID_STATUS.includes(status)) {
    throw new Error(`Invalid status "${s}". Valid statuses: ${VALID_STATUS.join(", ")}. Deletion is not a status; use the MCP remove tool or CLI rm.`);
  }
  if (status === PARK_STATUS) {
    throw new Error(`Status "${PARK_STATUS}" cannot be set by add or update. The executor holding the claim enters it with release({kind:"question"}) on an open question it asked, or by ending its turn after making ask's SendMessage; answering the last open question leaves it.`);
  }
  return status;
}
function coercePriority(p, fallback) {
  p = String(p || "").toLowerCase();
  return VALID_PRIORITY.includes(p) ? p : fallback;
}
const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 };
function priorityRank(p) {
  return Object.prototype.hasOwnProperty.call(PRIORITY_RANK, p) ? PRIORITY_RANK[String(p)] ?? 9 : 9;
}
function stableExecutorName(ticket, artifactMode = false) {
  if (!ticket || !ticket.model || !ticket.effort) throw new Error("dispatch executor requires a routable ticket.");
  const resolved = resolveExec(ticket.model, ticket.effort);
  if (!resolved || !resolved.agent) throw new Error(`no stable executor for ${ticket.model} at ${ticket.effort}.`);
  if (artifactMode || sharedTreeArtifactMode(ticket) || !dispatchReadOnly(ticket)) return resolved.agent;
  if (resolved.readOnlyAgent) return resolved.readOnlyAgent;
  return resolved.backend === "codex" ? stableReadOnlyDispatchName(ticket.effort) : stableReadOnlyClaudeName(ticket.effort);
}
const DIRECT_REASON_MIN_LENGTH = 20;
function isRoutedTicket(ticket) {
  return Boolean(ticket && ticket.model && ticket.effort && ticket.exec);
}
function expectedClaimExecutor(ticket) {
  const prepared = canonicalPreparedDispatchExecutor(ticket);
  if (ticket?.dispatch?.executor || ticket?.dispatchExecutor) return prepared;
  return isRoutedTicket(ticket) ? stableExecutorName(ticket) : prepared;
}
function directReason(reason) {
  const value = String(reason || "").trim();
  return value.length >= DIRECT_REASON_MIN_LENGTH ? value : null;
}
const INVALID_DIRECT_REASON_PATTERNS = [
  /context already loaded/i,
  /small change/i,
  /faster (?:myself|to do (?:it )?myself)/i,
  /(?:handoff|transfer) cost/i,
  /(?:needs?|requires?) (?:investigation|other[- ]file reading)/i,
  /(?:new behavior|new API(?: surface)?)/i,
  /failing test (?:does not|doesn't) pinpoint/i
];
function directReasonAllowed(reason) {
  return !INVALID_DIRECT_REASON_PATTERNS.some((pattern) => pattern.test(String(reason || "")));
}
function lifecycleBaseline(slug, ticket, purpose) {
  const preparedAt = String(ticket.dispatch?.preparedAt || ticket.updatedAt || (/* @__PURE__ */ new Date()).toISOString());
  const project = readMeta(slug);
  const projectPath = String(project?.path || "").trim();
  const revision = project?.sourceRevisionAdapter === FILESYSTEM_SNAPSHOT_ADAPTER ? filesystemSnapshotBaseline(slug, preparedAt) : Object.freeze({
    source: "git",
    value: String(commitScope.headCommit(projectPath) || ticket.id || ticket.ref),
    observedAt: preparedAt
  });
  return Object.freeze({ revision, purpose });
}
function recordLifecycleAttempt(ticket, attempt) {
  ticket.lifecycleAttempt = attempt;
  if (ticket.dispatch) ticket.dispatch.lifecycleAttempt = attempt;
}
function lifecycleAttemptFromFacts(slug, ticket, authority, purpose, direct) {
  const persistedAttempt = ticket.lifecycleAttempt || ticket.dispatch?.lifecycleAttempt;
  const baseline = persistedAttempt?.baseline || lifecycleBaseline(slug, ticket, purpose);
  const preparedCompatibility = persistedAttempt?.preparedCompatibility || ticket.dispatch?.preparedCompatibility;
  let current = direct ? prepareDirectAttempt(baseline, persistedAttempt?.authority || authority) : prepareAttempt(baseline, persistedAttempt?.authority || authority, preparedCompatibility);
  const dispatch2 = ticket.dispatch;
  if (direct) {
    if (ticket.claim || ticket.submission) current = transitionAttempt(current, "claim_direct");
  } else if (dispatch2) {
    if (dispatch2.launchedAt) current = transitionAttempt(current, "launch");
    if (dispatch2.boundAt || ticket.claim || ticket.submission) {
      current = transitionAttempt(current, current.state === "launched" ? "bind" : "bind_claim_token");
    }
    if (ticket.claim || ticket.submission) current = transitionAttempt(current, "claim");
  }
  if (ticket.submission) {
    for (const event of ["start_work", "verify", "submit"]) current = transitionAttempt(current, event);
  }
  const diagnostic = attemptDiagnostic(current);
  if (diagnostic) throw new Error(`lifecycle refused ${ticket.ref}: ${diagnostic.message}`);
  return current;
}
function liveRuntimeClaim(slug, ticket, by) {
  const claimant = String(by || "").trim();
  if (!claimant) return null;
  for (const project of listProjects({ all: true })) {
    for (const candidate of listTickets(project.slug)) {
      const dispatch2 = dispatchState(candidate);
      if (project.slug === slug && candidate.id === ticket?.id) continue;
      if (!candidate.claim?.by || candidate.claim.by !== claimant || candidate.status === "done" || !dispatch2 || dispatch2.terminalAt || claimReclaimable(candidate)) continue;
      return candidate;
    }
  }
  return null;
}
function claimAdmission(slug, idOrRef, opts) {
  opts = opts || {};
  const ticket = getTicket(slug, idOrRef);
  if (!ticket) return { ok: false, reason: "not_found" };
  if (opts.direct) return { ok: true, ticket, token: null };
  if (opts.effort != null) {
    const derivedEffort = ticket.effort || (CLAUDE_RUNTIMES.includes(ticket.model) ? "low" : null);
    const claimedEffort = String(opts.effort).toLowerCase();
    if (derivedEffort && claimedEffort !== derivedEffort) {
      const resolved = resolveExec(ticket.model, derivedEffort);
      const expectedExecutor = expectedClaimExecutor(ticket) || resolved && resolved.agent || `sidequest-exec-${derivedEffort}`;
      return {
        ok: false,
        reason: "effort_mismatch",
        ticket,
        derivedModel: ticket.model,
        derivedEffort,
        claimedEffort,
        expectedExecutor,
        message: `${ticket.ref} resolves to ${ticket.model}·${derivedEffort}, but ${claimedEffort} was requested. Run sidequest dispatch ${ticket.ref}, then spawn ${expectedExecutor}.`
      };
    }
  }
  const token = dispatchTokenForRequest(opts.token, opts.tokenFile);
  if (!ticket.dispatchNonce) {
    if (!opts.executor || !ticket.exec || ticket.exec.backend !== "codex") return { ok: true, ticket, token };
    const expectedExecutor = expectedClaimExecutor(ticket);
    if (opts.executor === expectedExecutor) return { ok: true, ticket, token };
    return {
      ok: false,
      reason: "executor_mismatch",
      ticket,
      derivedModel: ticket.model,
      derivedEffort: ticket.effort,
      executor: opts.executor,
      expectedExecutor,
      message: `${ticket.ref} resolves to ${ticket.exec.runsLabel} · ${ticket.effort} (${ticket.exec.backend}), but ${opts.executor} is not its generated executor. Run sidequest dispatch ${ticket.ref}, then spawn ${expectedExecutor}.`
    };
  }
  if (!dispatchTokenMatches(ticket.dispatchNonce, token)) {
    if (isSupersededDispatchToken(ticket, token)) {
      return {
        ok: false,
        reason: "token",
        ticket,
        message: `${ticket.ref}'s dispatch was superseded by a newer preparation. Re-read this dispatch's token from its own briefing before claiming.`
      };
    }
    return { ok: false, reason: "token", ticket };
  }
  const preparedExecutor = canonicalPreparedDispatchExecutor(ticket);
  if (opts.executor !== preparedExecutor) {
    return {
      ok: false,
      reason: "executor_mismatch",
      ticket,
      derivedModel: ticket.model,
      derivedEffort: ticket.effort,
      executor: opts.executor || null,
      expectedExecutor: preparedExecutor,
      message: `${ticket.ref} has a prepared dispatch for ${preparedExecutor}, not ${opts.executor || "this executor"}. Re-run sidequest dispatch ${ticket.ref} and claim with its returned executor and token.`
    };
  }
  return { ok: true, ticket, token };
}
function bindClaimRuntimeIdentity(slug, idOrRef, opts) {
  const agentId = String(opts?.agentId || "").trim();
  const found = getTicket(slug, idOrRef);
  if (!agentId || !found) return { ok: false, reason: !found ? "not_found" : "missing_identity" };
  const reconciled = claimWorktreeReconciliation(slug, found.id, {
    sessionId: opts?.sessionId,
    agentId,
    observedWorktree: opts?.observedWorktree,
    observedCheckout: opts?.observedCheckout
  });
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    if (!ticket) return { ok: false, reason: "not_found" };
    const admission = claimAdmission(slug, ticket.id, opts);
    if (!admission.ok) return admission;
    const state = dispatchState(ticket);
    if (!state || state.terminalAt || !["prepared", "launched", "claimed"].includes(state.outcome)) {
      return { ok: false, reason: "dispatch_unavailable", ticket };
    }
    const sessionId = String(opts?.sessionId || "").trim();
    if (!sessionId || String(state.sessionId || "").trim() !== sessionId) {
      return { ok: false, reason: "session_mismatch", ticket };
    }
    const boundAgentId = String(state.agentId || "").trim();
    if (boundAgentId && boundAgentId !== agentId) {
      return { ok: false, reason: "runtime_identity_mismatch", ticket };
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    if (!reconciled.ok) {
      recordClaimWorktreeRefusal(ticket, state, agentId, reconciled, now);
      putTicket(slug, ticket);
      return { ok: false, reason: reconciled.reason, ticket, leased: reconciled.leased || null, observed: reconciled.observed || null };
    }
    if (!recordDispatchRuntimeIdentity(slug, state, agentId, null, now, reconciled.facts)) {
      return { ok: false, reason: "runtime_identity_mismatch", ticket };
    }
    if (reconciled.facts || reconciled.proven) recordProvenLeaseOccupancy(state, agentId, now);
    clearClaimWorktreeRefusal(state);
    state.bindSource = "claim_runtime_identity";
    stampDispatchEvent(ticket, "claim-runtime-identity", now);
    putTicket(slug, ticket);
    return { ok: true, ticket, exchangedWith: reconciled.exchangedWith || null };
  });
}
function claimTicket(slug, idOrRef, by, opts) {
  opts = opts || {};
  by = String(by || "agent");
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: "not_found" };
  const result = withTicketLock(slug, found.id, () => {
    const t2 = getTicket(slug, found.id);
    if (!t2) return { ok: false, reason: "not_found" };
    const candidateReview = submissionReviewRelation(slug, t2);
    if (candidateReview) {
      return {
        ok: false,
        reason: "candidate_review_locked",
        ticket: t2,
        message: reviewLockMessage("claim", t2, candidateReview)
      };
    }
    const delay = testClaimLockDelayMs();
    if (delay) busyWait(delay);
    if (t2.status === PARK_STATUS && !(t2.park?.mode === "held" && t2.claim && t2.claim.by === by)) {
      return { ok: false, reason: "awaiting_user", ticket: t2, message: `${t2.ref} is parked (${t2.park?.mode || "released"}) on open questions to the user; pulse({ref:"${t2.ref}"}) lists them. Answer each with answer({ref:"${t2.ref}", ...}), or answer({decline:true}) to let the executor ask at runtime; the last answer unparks it.` };
    }
    const directClaimReason = directReason(opts.reason);
    if (opts.direct && isRoutedTicket(t2) && !directClaimReason) return { ok: false, reason: "direct_reason_required", ticket: t2 };
    if (opts.direct && isRoutedTicket(t2) && !directReasonAllowed(directClaimReason)) return { ok: false, reason: "direct_not_allowed", ticket: t2, expectedExecutor: expectedClaimExecutor(t2) };
    const admission = claimAdmission(slug, found.id, opts);
    if (!admission.ok) return admission;
    const currentDispatch = dispatchState(t2);
    const terminalDispatch = Boolean(currentDispatch?.terminalAt && currentDispatch?.outcome);
    if (opts.direct && t2.dispatchNonce && !terminalDispatch) return { ok: false, reason: "direct_conflict", ticket: t2 };
    if (opts.direct && t2.dispatchNonce && terminalDispatch && !opts.force) return { ok: false, reason: "terminal_claim_takeover_required", ticket: t2 };
    if (!opts.direct && isRoutedTicket(t2) && !t2.dispatchNonce) return { ok: false, reason: "dispatch_required", ticket: t2 };
    if (currentDispatch?.preparedCompatibility?.pluginInstall && t2.dispatchNonce) {
      const currentInstall = checkSidequestInstall(readMeta(slug)?.path || "");
      if (preparedCompatibilityHasProvenMismatch(currentDispatch, currentInstall)) {
        const retired = retirePreparedCompatibilityStaleAttempt(slug, t2);
        return {
          ok: false,
          reason: "prepared_compatibility_stale",
          ticket: retired,
          message: `claim: refused ${t2.ref}; its prepared Sidequest install snapshot is stale, so this dispatch attempt was retired. Stop without claiming; the orchestrator can dispatch a fresh token.`
        };
      }
    }
    if (t2.status === "done") return { ok: false, reason: "done", ticket: t2 };
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const lifecycleAuthority = { actor: by, operation: "claim", sessionId: opts.sessionId || null };
    const directExecution = opts.direct || !currentDispatch;
    let activeAttempt = directExecution ? lifecycleAttemptFromFacts(slug, t2, lifecycleAuthority, "dispatch", true) : lifecycleAttemptFromFacts(slug, t2, lifecycleAuthority, "dispatch", false);
    if (!directExecution && opts.requireBoundAgent && currentDispatch && activeAttempt.state === "prepared") {
      const boundAttempt = bindDispatchClaimToken(currentDispatch, activeAttempt, opts.sessionId, opts.executor, now);
      if (boundAttempt) activeAttempt = boundAttempt;
    }
    if (!directExecution && opts.requireBoundAgent && currentDispatch && activeAttempt.state === "launched" && !currentDispatch.boundAt) {
      const boundAttempt = bindDispatchClaimToken(currentDispatch, activeAttempt, opts.sessionId, opts.executor, now);
      if (boundAttempt) activeAttempt = boundAttempt;
    }
    if (!directExecution && !opts.requireBoundAgent && ["prepared", "launched"].includes(activeAttempt.state)) {
      activeAttempt = transitionAttempt(activeAttempt, "bind_claim_token");
    }
    if (!directExecution && opts.requireBoundAgent && activeAttempt.state !== "bound" && activeAttempt.state !== "claimed") {
      currentDispatch.failedClaimSurrender = {
        by,
        executor: String(opts.executor || ""),
        sessionId: opts.sessionId ? String(opts.sessionId) : null,
        tokenDigest: dispatchTokenDigest(admission.token),
        tokenPrefix: dispatchTokenPrefix(admission.token),
        at: now
      };
      stampDispatchEvent(t2, opts.source || "claim", now);
      putTicket(slug, t2);
      queueEventNotification(slug, t2, t2.lastEventType, t2.lastEventSource);
      return {
        ok: false,
        reason: "unbound_dispatch",
        ticket: t2,
        message: `claim: refused ${t2.ref}; this runtime presented the current token and executor but did not bind to the prepared dispatch. ${by} may immediately release this attempt with kind technical_blocker, using this refusal as the command/output evidence and the same session identity when one was supplied, then stop.`
      };
    }
    const crossedLease = !directExecution && opts.requireBoundAgent && currentDispatch ? claimWorktreeLeaseRefusal(t2, currentDispatch) : null;
    if (crossedLease) {
      currentDispatch.failedClaimSurrender = {
        by,
        executor: String(opts.executor || ""),
        sessionId: opts.sessionId ? String(opts.sessionId) : null,
        tokenDigest: dispatchTokenDigest(admission.token),
        tokenPrefix: dispatchTokenPrefix(admission.token),
        at: now
      };
      stampDispatchEvent(t2, opts.source || "claim", now);
      putTicket(slug, t2);
      queueEventNotification(slug, t2, t2.lastEventType, t2.lastEventSource);
      return { ok: false, reason: crossedLease.reason, ticket: t2, message: crossedLease.message };
    }
    if (currentDispatch?.resumedAt && isolatedDispatchWorktreeMissing(currentDispatch)) return { ok: false, reason: "worktree_missing", ticket: t2 };
    if (pendingSubmission(t2) && !opts.force) return { ok: false, reason: "submitted", ticket: t2, submission: t2.submission };
    const held2 = t2.claim;
    if (held2 && held2.by && held2.by !== by && !claimReclaimable(t2) && !opts.force) {
      return { ok: false, reason: "claimed", ticket: t2, claim: held2 };
    }
    const runtimeClaim = !opts.direct && !opts.force ? liveRuntimeClaim(slug, t2, by) : null;
    if (runtimeClaim) {
      return {
        ok: false,
        reason: "runtime_claimed",
        ticket: t2,
        claim: runtimeClaim.claim,
        message: `claim: refused ${t2.ref}; this runtime already holds ${runtimeClaim.ref}. One runtime may hold one live ticket claim. The orchestration session must dispatch any review or follow-up.`
      };
    }
    const claimRuntime = currentDispatch ? {
      sessionId: currentDispatch.sessionId || opts.sessionId || null,
      executor: currentDispatch.executor || null,
      agentId: currentDispatch.agentId || null,
      agentName: currentDispatch.agentName || null
    } : opts.sessionId ? {
      sessionId: String(opts.sessionId),
      executor: null,
      agentId: null,
      agentName: null
    } : null;
    t2.claim = {
      by,
      at: now,
      generation: crypto.randomUUID(),
      ...claimRuntime ? { runtime: claimRuntime } : {}
    };
    if (opts.direct && opts.force && terminalDispatch && held2?.by && held2.by !== by) {
      t2.claimTakeover = {
        by,
        at: now,
        previousBy: held2.by,
        evidence: {
          outcome: currentDispatch.outcome,
          terminalAt: currentDispatch.terminalAt,
          terminalSource: currentDispatch.terminalSource || null
        }
      };
    }
    if (t2.storyId && !Number.isInteger(t2.dispatch?.storyLogRevision)) {
      const story = getStory(slug, t2.storyId);
      if (story) t2.storyLogSeenSeq = Number(story.logRevision) || 0;
    }
    t2.claimRelease = null;
    if (opts.direct && isRoutedTicket(t2)) {
      t2.directClaim = {
        by,
        at: now,
        model: t2.model,
        effort: t2.effort,
        executor: opts.executor ? String(opts.executor) : null,
        source: opts.source ? String(opts.source) : "store",
        reason: directReason(opts.reason)
      };
    }
    const state = dispatchState(t2);
    if (state) {
      delete state.failedClaimSurrender;
      state.sessionId = opts.sessionId ? String(opts.sessionId) : state.sessionId || null;
      state.claimedAt = now;
      state.outcome = "claimed";
    }
    const previousStatus = t2.status;
    const preClaimAttempt = activeAttempt;
    if (directExecution && preClaimAttempt.state !== "prepared" && preClaimAttempt.state !== "claimed") {
      return { ok: false, reason: "invalid_transition", ticket: t2, message: "Cannot directly claim an attempt after execution started." };
    }
    if (!directExecution && preClaimAttempt.state !== "bound" && preClaimAttempt.state !== "claimed") {
      return { ok: false, reason: "invalid_transition", ticket: t2, message: "Cannot claim a dispatched attempt before it is bound." };
    }
    const claimedAttempt = preClaimAttempt.state === "claimed" ? preClaimAttempt : transitionAttempt(preClaimAttempt, directExecution ? "claim_direct" : "claim");
    const claimDiagnostic = attemptDiagnostic(claimedAttempt);
    if (claimDiagnostic) return { ok: false, reason: claimDiagnostic.code, ticket: t2, message: claimDiagnostic.message };
    recordLifecycleAttempt(t2, claimedAttempt);
    if (opts.status !== false) t2.status = coerceStatus(opts.status || "doing", t2.status);
    if (t2.status !== previousStatus) t2.statusTransition = { from: previousStatus, to: t2.status, at: now };
    if (state) stampDispatchEvent(t2, opts.source || "cli", now);
    else {
      t2.lastEventType = "status";
      t2.lastEventSource = opts.source ? String(opts.source) : "cli";
      t2.updatedAt = now;
    }
    putTicket(slug, t2);
    if (opts.sessionId) registerWorker(opts.sessionId, slug, t2.id, by);
    queueEventNotification(slug, t2, t2.lastEventType, t2.lastEventSource);
    return { ok: true, ticket: t2 };
  });
  if (result.reason !== "busy" || opts.force) return result;
  const t = getTicket(slug, found.id);
  const held = t && t.claim;
  if (held && held.by && held.by !== by && !claimReclaimable(t)) {
    return { ok: false, reason: "claimed", ticket: t, claim: held };
  }
  return result;
}
function nullableText(value) {
  const text = value == null ? "" : String(value).trim();
  return text || null;
}
function oracleMarker(dispatch2, opts, at) {
  const ask = nullableText(opts && opts.oracle);
  if (!ask) return null;
  const round = Number(dispatch2 && dispatch2.launchSeq);
  if (!Number.isInteger(round) || round < 1) {
    throw new Error("oracle release requires an active dispatched round");
  }
  return {
    round,
    at,
    candidate: nullableText(opts && opts.candidate),
    deliverable: nullableText(opts && opts.deliverable),
    ask
  };
}
function clearOracleMarker(ticket) {
  if (!ticket || !ticket.oracle) return false;
  ticket.oracle = null;
  return true;
}
function failedClaimCanSurrender(ticket, dispatch2, by, opts) {
  const authorization = dispatch2?.failedClaimSurrender;
  const nonce = String(ticket?.dispatchNonce || "").trim();
  if (!authorization || !nonce || opts?.releaseKind !== "technical_blocker") return false;
  if (String(authorization.by || "") !== String(by || "")) return false;
  if (String(authorization.executor || "") !== String(dispatch2?.executor || "")) return false;
  if (String(authorization.tokenDigest || "") !== dispatchTokenDigest(nonce)) return false;
  const authorizedSessionId = String(authorization.sessionId || "").trim();
  return !authorizedSessionId || authorizedSessionId === String(opts?.sessionId || "").trim();
}
function releaseTicket(slug, idOrRef, by, opts) {
  opts = opts || {};
  by = String(by || "agent");
  const releaseComment = opts.releaseComment ? prepareComment(opts.releaseComment) : null;
  if (releaseComment && !releaseComment.ok) throw new Error(`release comment ${releaseComment.reason}`);
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: "not_found" };
  const result = withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id);
    if (!t) return { ok: false, reason: "not_found" };
    if (t.status === "done" && !opts.force) {
      const completion = t.completion;
      const key = completion && [t.id, completion.claimAt || completion.at, by, "done"].join(":");
      if (opts.status === "done" && completion && completion.key === key && completion.by === by && completion.state === "done") {
        const comment2 = Array.isArray(t.comments) && completion.commentId ? t.comments.find((entry) => entry.id === completion.commentId) || null : null;
        return { ok: true, idempotent: true, ticket: t, comment: comment2 };
      }
      return { ok: false, reason: "done", ticket: t };
    }
    const held = t.claim;
    const heldOwner = String(held?.by || "").trim();
    const submissionOwner = String(t.submission?.by || "").trim();
    const controlPlaneDone = opts.status === "done" && opts.completionAuthority === CONTROL_PLANE_COMPLETION;
    let reopenedSubmission = null;
    if (opts.status && pendingSubmission(t)) {
      const reopenStatus = coerceStatus(opts.status, t.status);
      if (reopenStatus !== "done") {
        if (!opts.force) {
          return {
            ok: false,
            reason: "pending_submission",
            ticket: t,
            submission: t.submission,
            message: `${heldOwner ? "" : `${t.ref} has no claim to release. `}${t.ref} has a pending submission (commit ${String(t.submission.commit).slice(0, 12)}) parked READY_FOR_INTEGRATION. release cannot move it to "${reopenStatus}" and leave the submission in place. For a review rejection, use \`sidequest rework ${t.ref} --by ${t.submission.by ? t.submission.by : "<candidate-owner>"} --review <evidence> --reason "what needs repair"\` (by is the candidate owner, never the reviewer), then dispatch the ticket for repair. When a reviewed candidate already landed through an external conflict resolution, use the integrate route with deliveryCommit and reason. It verifies the named reachable delivery against the submitted content and merged tree before closing. Candidate-owner \`--force\` and \`submit --clear\` intentionally drop the candidate and are only for an integration bounce.`
          };
        }
        reopenedSubmission = t.submission;
      }
    }
    const executorDone = opts.status === "done" && !controlPlaneDone;
    const dispatch2 = dispatchState(t);
    const artifactDispatch = sharedTreeArtifactMode(t);
    const declaredFiles = dispatch2 && Array.isArray(dispatch2.declaredFiles) ? dispatch2.declaredFiles : normalizeFiles(t.files);
    const liveClaim = Boolean(held && held.by);
    const activeDispatch = Boolean(t.dispatchNonce || dispatch2 && !dispatch2.terminalAt);
    const surrenderingFailedClaim = !liveClaim && activeDispatch && failedClaimCanSurrender(t, dispatch2, by, opts);
    if (!liveClaim && activeDispatch && !surrenderingFailedClaim && !opts.force) {
      const foundState = dispatch2?.outcome || (t.dispatchNonce ? "prepared" : "unknown");
      return {
        ok: false,
        reason: "unclaimed_active_dispatch",
        message: `${t.ref} has an active ${foundState} dispatch but no claim owned by ${by}. Do not release another runtime's attempt. A claimant whose current token and executor were accepted but whose runtime could not bind receives an unbound_dispatch refusal that authorizes the same claimant to release with kind technical_blocker. Otherwise wait for the current attempt's terminal hook, then have the orchestrator dispatch once from todo. recoveryEvidence applies only when a prepared, launched, or bound dispatch never claimed and terminal-agent evidence confirms that runtime ended. After a terminal dispatch, deliver verified landed work through \`sidequest groomClose ${t.ref} --by <integrator> --deliveryCommit <sha>\`.`,
        ticket: t
      };
    }
    const activeArtifactDispatch = artifactDispatch && liveClaim && activeDispatch;
    const activeWorkingTreeDelivery = dispatch2?.workingTreeDelivery === true && liveClaim && activeDispatch;
    const activeNonRepoOutput = dispatch2?.nonRepoOutput === true && liveClaim && activeDispatch;
    const readonlyDispatch = dispatch2?.readonly === true || isReadOnlyExecutor(dispatch2?.executor);
    const activeReadOnlyDispatch = readonlyDispatch && liveClaim && activeDispatch;
    const terminalReadOnlyOracle = readonlyDispatch && t.release?.kind === "oracle";
    let sharedTreeCommittedScope = false;
    let completionDelta = null;
    if (executorDone && liveClaim && activeDispatch) {
      const reviewTree = reviewCandidateTreeRefusal(slug, t);
      if (reviewTree) return Object.assign({ ticket: t }, reviewTree);
    }
    if (executorDone && liveClaim && activeDispatch) {
      completionDelta = dispatchDelta(slug, t);
      if (completionDelta.ok && !activeArtifactDispatch) {
        const scopedCommitted = completionDelta.committed.filter((file) => commitScope.isInScope(file, declaredFiles));
        sharedTreeCommittedScope = dispatch2?.sharedTree === true && scopedCommitted.length > 0;
        const scopedWorking = completionDelta.working.filter((file) => commitScope.isInScope(file, declaredFiles));
        const sharedTreeReadOnly = activeReadOnlyDispatch && dispatch2?.sharedTree === true;
        const scopedChanges = activeReadOnlyDispatch && !sharedTreeReadOnly ? Array.from(/* @__PURE__ */ new Set([...scopedWorking, ...scopedCommitted])) : [];
        if (scopedChanges.length) {
          const paths = scopedChanges.sort();
          const mode = activeReadOnlyDispatch ? "read-only dispatch" : "declared scope";
          return {
            ok: false,
            reason: "done_scope_violation",
            message: `${t.ref} cannot close with done: ${mode} has dirty or committed paths inside its declared scope since dispatch base: ${paths.join(", ")}. Scoped-commit work that belongs to this ticket after a scope request, or restore the paths that do not.`,
            ticket: t,
            unscopedPaths: paths
          };
        }
      }
    }
    if (executorDone && activeArtifactDispatch) {
      const scopeCheck = artifactScopeCheck(slug, t, dispatch2);
      if (!scopeCheck.ok) return Object.assign({ ticket: t }, scopeCheck);
    }
    if (executorDone && activeWorkingTreeDelivery) {
      let delivery;
      try {
        delivery = workingTreeDeliveryCloseout(slug, t, completionDelta);
      } catch (error) {
        return { ok: false, reason: "working_tree_delivery_unavailable", ticket: t, message: `${t.ref} cannot inspect its working-tree deliverable: ${error?.message || error}` };
      }
      if (!delivery.ok) return Object.assign({ ticket: t }, delivery);
      const verification = workingTreeVerification(t, delivery.candidate);
      if (!verification.ok) return Object.assign({ ticket: t }, verification);
      opts.completionProvenance = {
        purpose: "working-tree",
        workingTree: {
          candidate: delivery.candidate,
          changedPaths: delivery.changedPaths,
          verification: verification.verification
        }
      };
    }
    if (executorDone && !liveClaim && t.claimRelease) {
      return {
        ok: false,
        reason: "claim_released",
        message: autoReleasedClaimMessage(t.ref, t.claimRelease),
        ticket: t,
        claimRelease: t.claimRelease
      };
    }
    const provenNoOp = opts.cleanDeclaredScope === true || Boolean(dispatch2?.noOpRelease);
    if (executorDone && dispatch2 && declaredFiles.length && !provenNoOp && !sharedTreeCommittedScope && !activeReadOnlyDispatch && !terminalReadOnlyOracle && !activeArtifactDispatch && !activeWorkingTreeDelivery && !activeNonRepoOutput) {
      return {
        ok: false,
        reason: "submission_required",
        message: `${t.ref} has routed repository write scope. Its executor must commit and submit verified changes. A read-only dispatch may close with done, but readonly:false selects this write path unless the recorded last executor is read-only. If the ticket contract forbids commits, set workingTreeDelivery:true before dispatch and run it in the shared checkout; done then records its declared working-tree paths and matching pinned verify-capture. A clean declared scope may close as an external-deliverable completion only when the ticket explicitly sets externalDeliverable:true. The orchestrator can set that flag through update during this claim; then run the pinned command through the dispatched verify-capture wrapper for the current dispatch attempt and revision, and repeat done. Dirty or committed declared paths still require commit and submit. After a terminal dispatch, deliver verified landed work through \`sidequest groomClose ${t.ref} --by <integrator> --deliveryCommit <sha>\`.`,
        ticket: t
      };
    }
    if (executorDone && liveClaim && activeDispatch) {
      const completion = completionTreeCheck(slug, t, { explicitNoOp: opts.cleanDeclaredScope === true });
      if (!completion.ok) return Object.assign({ ticket: t }, completion);
      if (!completionDelta?.ok && dispatch2?.sharedTree === true && dispatch2?.baseCommit) {
        return {
          ok: false,
          reason: "dispatch_delta_unavailable",
          message: `${t.ref} cannot inspect the full dispatch delta before done closeout. Restore the dispatch worktree or release the ticket and dispatch again.`,
          ticket: t
        };
      }
    }
    const expectedClaim = opts.expectedClaim;
    if (expectedClaim && (!held?.by || held.by !== expectedClaim.by || held.at !== expectedClaim.at)) {
      return { ok: false, reason: "claim_changed", ticket: t, claim: held || null };
    }
    const bypassOwnership = controlPlaneDone && opts.completionAuthority === CONTROL_PLANE_COMPLETION;
    if (!bypassOwnership && submissionOwner && submissionOwner !== by) {
      return { ok: false, reason: "not_owner", ticket: t, submission: t.submission, ...held ? { claim: held } : {} };
    }
    const forcedTakeoverEvidence = String(opts.releaseReason || "").trim();
    const forcedTakeover = Boolean(opts.force || opts.forceClaimTakeover) && Boolean(forcedTakeoverEvidence) && heldOwner && heldOwner !== by && !claimReclaimable(t);
    const forcedTakeoverIdleMs = forcedTakeover ? claimIdleAge(t, Date.now()) : Number.NaN;
    if (!bypassOwnership && !forcedTakeover && heldOwner && heldOwner !== by && !claimReclaimable(t)) {
      const skip = claimSkipReason(t);
      return {
        ok: false,
        reason: "not_owner",
        ticket: t,
        claim: held,
        message: `${t.ref} is claimed by "${heldOwner}" rather than you, and the board does not call that claim reclaimable: ${skip ? skip.reason : "it is live."} ${forcedClaimReleaseGuidance(t.ref, heldOwner)}`
      };
    }
    const oracleRequested = nullableText(opts.oracle);
    const oracleRelease = opts.releaseKind === "oracle";
    if (oracleRelease && !oracleRequested) throw new Error("oracle release requires a non-empty oracle ask");
    if (oracleRequested && !oracleRelease) throw new Error("oracle ask requires release kind oracle");
    if (oracleRelease && coerceStatus(opts.status || "awaiting-oracle", t.status) !== "awaiting-oracle") {
      throw new Error("oracle release must set the ticket to awaiting-oracle");
    }
    if (oracleRelease && t.oracle && !t.oracle.verdict) {
      throw new Error("ticket already awaits an oracle verdict");
    }
    if (oracleRequested) oracleMarker(dispatch2, opts, null);
    const questionRelease = opts.releaseKind === "question";
    const requestedStatus = opts.status ? coerceStatus(opts.status, null) : null;
    if (questionRelease && requestedStatus && requestedStatus !== PARK_STATUS) {
      throw new Error(`question release must set the ticket to ${PARK_STATUS}`);
    }
    const parkStates = parkQuestionStates(slug, t.ref);
    const openParkQuestions = openBlockingQuestions(parkStates);
    const detachRelease = !questionRelease && !oracleRelease && requestedStatus === "todo" && (opts.requireReleaseVerdict === true || opts.claimRelease?.kind === "session_ended" || opts.parkDetach === true);
    const claimAskedQuestions = liveClaim ? heldParkQuestions(parkStates, held, { requireSent: false }) : [];
    const detachToPark = detachRelease && openParkQuestions.length > 0 && (t.status === PARK_STATUS || claimAskedQuestions.length > 0);
    if (requestedStatus === PARK_STATUS && !questionRelease && !detachToPark) {
      throw new Error(`release cannot set ${PARK_STATUS} without kind "question"; that kind parks the holder's claim on an open question it asked.`);
    }
    if (questionRelease) {
      if (!liveClaim || heldOwner !== by) {
        return { ok: false, reason: "not_claimed", ticket: t, message: `Only the executor holding ${t.ref}'s claim may park it on a question.` };
      }
      if (!openParkQuestions.length) {
        return {
          ok: false,
          reason: "no_open_question",
          ticket: t,
          message: `${t.ref} has no open blocking question in its question log, so there is nothing to park on. Ask first with ask({ref:"${t.ref}", ...}) and make the SendMessage it returns; release kind "question" only parks on a question that is already open.`
        };
      }
      const writableDispatch = Boolean(dispatch2) && !readonlyDispatch;
      const checkpointAtMs = Date.parse(t.checkpoint?.at);
      const claimAtMs = Date.parse(held?.at);
      const checkpointed = Boolean(t.checkpoint) && t.checkpoint.by === by && (!Number.isFinite(claimAtMs) || Number.isFinite(checkpointAtMs) && checkpointAtMs >= claimAtMs);
      if (writableDispatch && !checkpointed) {
        return {
          ok: false,
          reason: "checkpoint_required",
          ticket: t,
          message: `${t.ref} is write-capable work, and a released park gives up the claim. Record a checkpoint first with checkpoint({ref:"${t.ref}", by:"${by}", commit or worktree, verify}), so the dispatch after the answer resumes this retained work, then release with kind "question" again.`
        };
      }
    }
    if (opts.requireReleaseVerdict) {
      if (!claimReleaseVerdict(t)) {
        return {
          ok: false,
          reason: "claim_live",
          message: `${t.ref} is still live-claimed by "${held && held.by}"; the sweep re-checked it under the lock and left it alone.`,
          ticket: t,
          claim: held
        };
      }
      const releaseBlocker = claimReleaseBlocker(slug, t);
      if (releaseBlocker) {
        const newlyChangedPaths = releaseBlocker.newlyChangedPaths || releaseBlocker.paths || [];
        const preExistingPaths = releaseBlocker.preExistingPaths || [];
        const baselineDetail = releaseBlocker.baselineRecorded ? ` Pre-existing unchanged paths: ${preExistingPaths.join(", ") || "none"}.` : " Pre-existing paths could not be distinguished because no dirty baseline was recorded.";
        const changedDetail = ` Newly changed paths: ${newlyChangedPaths.join(", ") || "none"}.`;
        return {
          ok: false,
          reason: releaseBlocker.kind,
          message: `${t.ref} claim release refused: ${releaseBlocker.reason}.${baselineDetail}${changedDetail}`,
          paths: newlyChangedPaths,
          preExistingPaths,
          newlyChangedPaths,
          ticket: t,
          claim: held
        };
      }
    }
    const noOpRelease = liveClaim && hasNoOpReleaseProof(slug, t, by);
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const previousStatus = t.status;
    let comment = null;
    if (releaseComment) {
      if (!Array.isArray(t.comments)) t.comments = [];
      comment = createComment(releaseComment, now);
      t.comments.push(comment);
    }
    if (oracleRelease) {
      t.oracle = oracleMarker(dispatch2, opts, now);
      writeOracleExperimentRound(slug, t);
    }
    const closesPendingSubmission = opts.status === "done" && pendingSubmission(t);
    const lifecycleAlreadyTerminal = ["closed", "released"].includes(t.lifecycleAttempt?.state);
    const releasedAttempt = !closesPendingSubmission && t.lifecycleAttempt && !lifecycleAlreadyTerminal ? transitionAttempt(t.lifecycleAttempt, "release") : t.lifecycleAttempt;
    const releaseDiagnostic = releasedAttempt ? attemptDiagnostic(releasedAttempt) : null;
    if (releaseDiagnostic) {
      return {
        ok: false,
        reason: releaseDiagnostic.code,
        ticket: t,
        message: releaseDiagnostic.message
      };
    }
    if (releasedAttempt) recordLifecycleAttempt(t, releasedAttempt);
    t.claim = null;
    if (noOpRelease && dispatch2) dispatch2.noOpRelease = { by, at: now, claimAt: held?.at || null };
    if (opts.claimRelease) {
      t.claimRelease = Object.assign({ by, at: now, source: opts.source || "store" }, opts.claimRelease);
    } else if (forcedTakeover) {
      t.claimRelease = {
        by,
        at: now,
        source: opts.source || "store",
        kind: "forced",
        reason: forcedTakeoverEvidence,
        takenFrom: heldOwner,
        claimAt: held?.at || null,
        idleMs: Number.isFinite(forcedTakeoverIdleMs) ? forcedTakeoverIdleMs : null
      };
    }
    const terminalOutcome = opts.status === "done" ? "done" : dispatch2?.outcome === "died" || opts.claimRelease?.kind === "session_ended" ? "died" : "released";
    const release = opts.releaseKind ? {
      kind: String(opts.releaseKind),
      reason: String(opts.releaseReason || "").trim() || null,
      evidence: opts.releaseEvidence || null,
      source: opts.source || "cli",
      at: now
    } : null;
    if (release) t.release = release;
    if (dispatch2) delete dispatch2.failedClaimSurrender;
    if (!dispatch2?.terminalAt || dispatch2.outcome !== terminalOutcome) {
      setDispatchTerminal(t, terminalOutcome, opts.source || "cli", {
        slug,
        failureShape: opts.failureShape || release?.kind || "unknown",
        releaseKind: release?.kind,
        releaseReason: release?.reason,
        releaseEvidence: release?.evidence
      });
    }
    t.dispatchNonce = null;
    t.dispatchExecutor = null;
    if (reopenedSubmission) t.submission = null;
    if (opts.status && !questionRelease && !detachToPark) t.status = coerceStatus(opts.status, t.status);
    else if (oracleRelease) t.status = "awaiting-oracle";
    let parkFollowUp = null;
    if (questionRelease || detachToPark) {
      const detach = questionRelease ? "question" : opts.claimRelease?.kind || (opts.parkDetach ? "no_send_message" : "abandoned");
      t.status = PARK_STATUS;
      applyPark(t, "released", openParkQuestions, heldOwner || by, now, detach);
      parkFollowUp = { kind: "park", states: openParkQuestions, detach, stage: previousStatus === PARK_STATUS ? "detach" : "enter" };
    } else if (t.park || previousStatus === PARK_STATUS) {
      clearPark(t);
    }
    if (!parkFollowUp && openParkQuestions.length && (t.status === "todo" || t.status === "done" || t.status === "awaiting-oracle")) {
      parkFollowUp = { kind: "withdraw", reason: t.status === "awaiting-oracle" ? "oracle" : "ticket-closed", states: openParkQuestions, wasParked: previousStatus === PARK_STATUS };
    }
    if (t.status !== previousStatus) t.statusTransition = { from: previousStatus, to: t.status, at: now };
    if (t.status === "todo" && (previousStatus !== "todo" || held && held.by)) {
      appendReworkEvent(t, "released_to_todo", {
        at: now,
        source: opts.source || "cli",
        by,
        fromStatus: previousStatus,
        toStatus: t.status
      });
    }
    if (reopenedSubmission) {
      appendReworkEvent(t, "submission_cleared", {
        at: now,
        source: opts.source || "cli",
        by,
        fromStatus: previousStatus,
        toStatus: t.status
      });
    }
    if (opts.workedBy) t.workedBy = opts.workedBy;
    if (t.status === "done") {
      t.completion = {
        key: [t.id, held && held.at ? held.at : now, by, "done"].join(":"),
        by,
        state: "done",
        claimAt: held && held.at ? held.at : null,
        at: now,
        commentId: null,
        ...dispatch2?.noOpRelease ? { purpose: "no-op", noOp: dispatch2.noOpRelease } : {},
        ...opts.completionProvenance || {}
      };
      if (opts.completionComment) {
        if (!Array.isArray(t.comments)) t.comments = [];
        comment = createComment(opts.completionComment, now);
        t.comments.push(comment);
        t.completion.commentId = comment.id;
      }
    }
    if (closesPendingSubmission) {
      const assembledAttempt = t.lifecycleAttempt?.state === "submitted" ? transitionAttempt(t.lifecycleAttempt, "assemble") : t.lifecycleAttempt;
      const integratedAttempt = assembledAttempt?.state === "assembled" ? transitionAttempt(assembledAttempt, "integrate") : assembledAttempt;
      const closedAttempt = integratedAttempt?.state === "integrated" ? transitionAttempt(integratedAttempt, "close") : integratedAttempt;
      const lifecycleDiagnostic = closedAttempt ? attemptDiagnostic(closedAttempt) : null;
      if (lifecycleDiagnostic) return { ok: false, reason: lifecycleDiagnostic.code, ticket: t, message: lifecycleDiagnostic.message };
      if (closedAttempt) recordLifecycleAttempt(t, closedAttempt);
      const integratedAt = (/* @__PURE__ */ new Date()).toISOString();
      const recordedDelivery2 = opts.recordedDelivery;
      t.submission = Object.assign({}, t.submission, {
        integratedAt,
        ...recordedDelivery2 ? {
          integration: Object.assign({
            outcome: "verified",
            mode: "recorded",
            pinnedCommit: t.submission.commit,
            resultingHead: recordedDelivery2.commit,
            targetBranch: recordedDelivery2.target.branch,
            targetRef: recordedDelivery2.target.upstream,
            deliveredAt: integratedAt,
            verifiedAt: integratedAt,
            evidence: recordedDelivery2.evidence
          }, recordedDelivery2.integration || {})
        } : {}
      });
    }
    if (dispatch2) stampDispatchEvent(t, opts.source || "cli", now);
    else {
      t.lastEventType = "status";
      t.lastEventSource = opts.source ? String(opts.source) : "cli";
      t.updatedAt = now;
    }
    putTicket(slug, t);
    if (opts.sessionId) unregisterClaim(opts.sessionId, slug, t.id);
    queueEventNotification(slug, t, t.lastEventType, t.lastEventSource);
    if (comment) queueEventNotification(slug, t, "comment", comment.source, { commentBody: comment.body });
    return {
      ok: true,
      ticket: t,
      comment,
      ...parkFollowUp ? { parkFollowUp } : {},
      ...reopenedSubmission ? { clearedSubmission: reopenedSubmission } : {},
      ...opts.completionComment && opts.completionComment.advisory ? { advisory: opts.completionComment.advisory } : {}
    };
  });
  return finishParkFollowUp(slug, result, opts.source || "cli");
}
function finishParkFollowUp(slug, result, source) {
  const followUp = result && result.ok ? result.parkFollowUp : null;
  if (!followUp) return result;
  delete result.parkFollowUp;
  const ticket = result.ticket;
  if (followUp.kind === "withdraw") {
    try {
      questionLog.withdrawQuestion(questionLog.questionLogDir(String(slug)), { ref: ticket.ref, reason: followUp.reason });
    } catch (_error) {
    }
    if (!followUp.wasParked) return result;
    addComment(slug, ticket.id, { by: "sidequest", kind: "comment", source, body: unparkCommentBody(ticket.ref, ticket.status, followUp.states, `The ${followUp.states.length === 1 ? "question was" : "questions were"} withdrawn (${followUp.reason}).`) });
    return result;
  }
  const why = followUp.detach === "question" ? 'The executor released with kind "question".' : followUp.stage === "detach" ? `The held claim detached (${followUp.detach}); the ticket stays parked and the claim is gone.` : `Detached: ${followUp.detach}.`;
  addComment(slug, ticket.id, { by: "sidequest", kind: "comment", source, body: parkCommentBody(ticket.ref, ticket.park?.mode || "released", followUp.states, why) });
  return result;
}
function applyPark(t, mode, states, by, at, detach) {
  const prior = t.park && typeof t.park === "object" ? t.park : null;
  t.park = {
    mode,
    qids: (states || []).map((state) => state?.qid).filter(Boolean),
    parkedAt: prior?.parkedAt || at,
    by: prior?.by || by || null,
    ...mode === "released" ? { releasedAt: at, ...detach ? { detach } : {} } : {}
  };
  return t.park;
}
function clearPark(t) {
  if (t && Object.prototype.hasOwnProperty.call(t, "park")) delete t.park;
}
function pushParkComment(t, body, at) {
  if (!Array.isArray(t.comments)) t.comments = [];
  t.comments.push(createComment({ by: "sidequest", kind: "comment", source: "sidequest", body }, at));
}
function resumeHeldPark(t, by, at) {
  if (!t || t.status !== PARK_STATUS || t.park?.mode !== "held") return false;
  const now = at || (/* @__PURE__ */ new Date()).toISOString();
  const states = (t.park.qids || []).map((qid) => ({ qid }));
  clearPark(t);
  t.status = "doing";
  t.statusTransition = { from: PARK_STATUS, to: "doing", at: now };
  pushParkComment(t, unparkCommentBody(t.ref, "doing", states, `${by} resumed work on its held claim.`), now);
  return true;
}
function parkHeldOnTurnEnd(slug, t, at) {
  if (!t || t.status !== "doing" || !t.claim || !t.claim.by) return false;
  const all = parkQuestionStates(slug, t.ref);
  const states = heldParkQuestions(all, t.claim);
  if (!states.length) return heldParkQuestions(all, t.claim, { requireSent: false }).length ? "detach" : false;
  const now = at || (/* @__PURE__ */ new Date()).toISOString();
  t.status = PARK_STATUS;
  applyPark(t, "held", states, t.claim.by, now);
  t.statusTransition = { from: "doing", to: PARK_STATUS, at: now };
  pushParkComment(t, parkCommentBody(t.ref, "held", states, `${t.claim.by} ended its turn after asking; it keeps its claim and worktree.`), now);
  return "held";
}
function detachUnsentPark(slug, idOrRef, expectedClaim) {
  if (!expectedClaim || !expectedClaim.by) return { ok: false, reason: "not_claimed" };
  return releaseTicket(slug, idOrRef, expectedClaim.by, { status: "todo", parkDetach: true, expectedClaim, source: "subagent-stop" });
}
function unparkTicket(slug, idOrRef, opts = {}) {
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: "not_found" };
  return withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id);
    if (!t) return { ok: false, reason: "not_found" };
    if (t.status !== PARK_STATUS) return { ok: true, ticket: t, unparked: false, reason: "not_parked" };
    const states = parkQuestionStates(slug, t.ref, { includeRecent: true });
    const open = openBlockingQuestions(states);
    if (open.length) return { ok: true, ticket: t, unparked: false, reason: "questions_open", open: open.map((state) => state.qid) };
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const toStatus = t.park?.mode === "held" && t.claim && t.claim.by ? "doing" : "todo";
    const closed = states.filter((state) => (t.park?.qids || []).includes(state.qid));
    clearPark(t);
    t.status = toStatus;
    t.statusTransition = { from: PARK_STATUS, to: toStatus, at: now };
    pushParkComment(t, unparkCommentBody(t.ref, toStatus, closed, opts.detail), now);
    t.lastEventType = "status";
    t.lastEventSource = opts.source || "sidequest";
    t.updatedAt = now;
    putTicket(slug, t);
    queueEventNotification(slug, t, t.lastEventType, t.lastEventSource);
    return { ok: true, ticket: t, unparked: true, status: toStatus };
  });
}
function releaseTerminalClaim(slug, idOrRef, expectedClaim, source) {
  const ticket = getTicket(slug, idOrRef);
  if (!ticket?.claim?.by || ticket.claim.by !== expectedClaim?.by || ticket.claim.at !== expectedClaim?.at) {
    return { ok: false, reason: "claim_changed", ticket: ticket || null };
  }
  const verdict = claimReleaseVerdict(ticket);
  if (!verdict || verdict.kind !== "observed_stop") return { ok: false, reason: "claim_live", ticket };
  const released = releaseTicket(slug, ticket.id, expectedClaim.by, {
    status: "todo",
    source,
    expectedClaim,
    requireReleaseVerdict: true,
    claimRelease: { kind: verdict.kind, reason: verdict.reason, idleMs: Number.isFinite(verdict.idleMs) ? verdict.idleMs : null }
  });
  if (released.ok && released.ticket?.status !== PARK_STATUS) {
    addComment(slug, ticket.id, {
      by: "sidequest",
      kind: "comment",
      source,
      body: claimReleaseNote(ticket, verdict)
    });
  }
  return released;
}
function makeWorkedBy(input) {
  if (!input) return null;
  const rawModel = input.model;
  if (rawModel == null || String(rawModel).trim() === "") return null;
  const model = normalizeReportedModel(rawModel) || (input.allowUnavailable ? String(rawModel).trim().toLowerCase() : null);
  if (!model || !input.allowUnavailable && !availableRoute(model)) {
    throw new Error(`invalid model "${rawModel}" — expected an available Claude runtime or discovered Codex model`);
  }
  let effort = null;
  const rawEffort = input.effort;
  if (rawEffort != null && String(rawEffort).trim() !== "") {
    const e = String(rawEffort).trim().toLowerCase();
    if (VALID_EFFORTS.indexOf(e) === -1) {
      throw new Error(`invalid effort "${rawEffort}" — expected one of: ${VALID_EFFORTS.join(", ")} (or omit for none)`);
    }
    effort = e;
  }
  const by = input.by != null && String(input.by).trim() ? String(input.by).trim() : null;
  const at = input.at && Number.isFinite(Date.parse(input.at)) ? new Date(input.at).toISOString() : (/* @__PURE__ */ new Date()).toISOString();
  return { model, effort, by, at };
}
function workingTreeDeliveryCandidate(slug, ticket) {
  const dispatch2 = dispatchState(ticket);
  const declaredFiles = Array.isArray(dispatch2?.declaredFiles) ? dispatch2.declaredFiles : [];
  const baselineRecorded = Array.isArray(dispatch2?.workingTreeDirtyBaseline);
  if (dispatch2?.workingTreeDelivery !== true || !declaredFiles.length) return null;
  const baselineEntries = baselineRecorded ? dispatch2.workingTreeDirtyBaseline : [];
  const baseline = new Map(baselineEntries.map((entry) => [dirtyPathKey(entry.path), entry]));
  const current = artifactWorkingState(slug, { allowLarge: !baselineRecorded });
  const currentByPath = new Map(current.map((entry) => [dirtyPathKey(entry.path), entry]));
  const changed = /* @__PURE__ */ new Map();
  for (const entry of baselineEntries) {
    if (!commitScope.isInScope(entry.path, declaredFiles)) continue;
    const currentEntry = currentByPath.get(dirtyPathKey(entry.path));
    if (!currentEntry || currentEntry.identity !== entry.identity) changed.set(entry.path, currentEntry?.identity || "missing");
  }
  for (const entry of current) {
    if (commitScope.isInScope(entry.path, declaredFiles) && (!baselineRecorded || !baseline.has(dirtyPathKey(entry.path)))) changed.set(entry.path, entry.identity);
  }
  const paths = Array.from(changed.keys()).sort();
  return {
    candidate: {
      source: "working-tree",
      value: crypto.createHash("sha256").update(JSON.stringify(paths.map((path2) => [path2, changed.get(path2)]))).digest("hex")
    },
    changedPaths: paths
  };
}
function workingTreeDeliveryCloseout(slug, ticket, completionDelta) {
  const dispatch2 = dispatchState(ticket);
  const candidate = workingTreeDeliveryCandidate(slug, ticket);
  if (!candidate) return { ok: false, reason: "working_tree_delivery_unavailable", message: `${ticket.ref} cannot inspect its pinned working-tree deliverable. Release it and dispatch again.` };
  const declaredFiles = dispatch2.declaredFiles;
  const baselineRecorded = Array.isArray(dispatch2.workingTreeDirtyBaseline);
  const baselineEntries = baselineRecorded ? dispatch2.workingTreeDirtyBaseline : [];
  const baseline = new Map(baselineEntries.map((entry) => [dirtyPathKey(entry.path), entry]));
  const current = artifactWorkingState(slug, { allowLarge: !baselineRecorded });
  const currentByPath = new Map(current.map((entry) => [dirtyPathKey(entry.path), entry]));
  const outside = /* @__PURE__ */ new Set();
  for (const entry of baselineEntries) {
    if (commitScope.isInScope(entry.path, declaredFiles)) continue;
    const currentEntry = currentByPath.get(dirtyPathKey(entry.path));
    if (!currentEntry || currentEntry.identity !== entry.identity) outside.add(entry.path);
  }
  for (const entry of current) {
    if ((!baselineRecorded || !baseline.has(dirtyPathKey(entry.path))) && !commitScope.isInScope(entry.path, declaredFiles)) outside.add(entry.path);
  }
  if (outside.size) return { ok: false, reason: "working_tree_scope_violation", message: `${ticket.ref} changed paths outside its working-tree deliverable: ${Array.from(outside).sort().join(", ")}. Revert them or release the ticket.`, unscopedPaths: Array.from(outside).sort() };
  const committed = Array.isArray(completionDelta?.committed) ? completionDelta.committed.filter((file) => commitScope.isInScope(file, declaredFiles)) : [];
  if (committed.length) return { ok: false, reason: "working_tree_commit_forbidden", message: `${ticket.ref} declares a working-tree deliverable, but committed declared paths: ${committed.join(", ")}. Restore the shared checkout to the uncommitted deliverable before closing.` };
  if (!candidate.changedPaths.length) return { ok: false, reason: "working_tree_delivery_empty", message: `${ticket.ref} has no changed declared paths to record as a working-tree deliverable.` };
  return { ok: true, ...candidate };
}
function externalDeliverableCloseout(slug, ticket) {
  if (ticket?.externalDeliverable !== true) {
    return {
      ok: false,
      reason: "external_deliverable_not_declared",
      message: `${ticket.ref} has routed repository write scope. A clean scope can close with done only when the ticket explicitly sets externalDeliverable:true. The orchestrator can set externalDeliverable:true through update during this claim, then this executor can rerun the pinned verify-capture wrapper and done.`
    };
  }
  const workspace = dispatchWorkspace(slug, ticket);
  if (!workspace) return { ok: false, reason: "external_deliverable_worktree_unavailable", message: `${ticket.ref} cannot inspect this dispatch worktree, so it cannot record an external-deliverable completion.` };
  const scope = completionScope(slug, ticket);
  const pending = commitScope.scopedWorkPending(workspace.root, scope, { base: workspace.base });
  if (!pending.ok) return { ok: false, reason: "external_deliverable_scope_unavailable", message: `Could not inspect the declared scope in ${workspace.root}: ${pending.message || pending.reason}.` };
  if (pending.pending) {
    const changes = [
      pending.working.length ? `uncommitted ${pending.working.join(", ")}` : null,
      pending.committed.length ? `committed but not submitted ${pending.committed.join(", ")}` : null
    ].filter(Boolean).join("; ");
    return { ok: false, reason: "external_deliverable_scope_dirty", message: `${ticket.ref} has declared repository changes (${changes}); commit and submit them instead of closing as an external-deliverable completion.` };
  }
  let revision;
  try {
    revision = String(execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
      cwd: workspace.root,
      encoding: "utf8",
      windowsHide: true,
      stdio: "pipe"
    })).trim().toLowerCase();
  } catch (error) {
    return { ok: false, reason: "external_deliverable_revision_unavailable", message: `${ticket.ref} cannot read the current revision for its external-deliverable verification capture: ${String(error?.message || error).trim()}` };
  }
  if (!revision) return { ok: false, reason: "external_deliverable_revision_unavailable", message: `${ticket.ref} cannot read the current revision for its external-deliverable verification capture.` };
  const candidate = { source: "git", value: revision };
  const verification = workingTreeVerification(ticket, candidate);
  if (!verification.ok) return verification;
  const capture = Array.isArray(ticket.verificationCaptures) ? ticket.verificationCaptures.find((entry) => entry?.status === "passed" && entry?.candidate?.source === candidate.source && entry?.candidate?.value === candidate.value && entry?.command === verification.verification.command && entry?.dispatchNonce === ticket.dispatchNonce) : null;
  return { ok: true, worktree: workspace.root, candidate, verification: verification.verification, capture: capture || null };
}
function completeTicket(slug, idOrRef, by, opts) {
  opts = opts || {};
  const ticket = getTicket(slug, idOrRef);
  const dispatched = resolvedDispatchRoute(ticket);
  const omittedProvenance = (opts.model == null || String(opts.model).trim() === "") && (opts.effort == null || String(opts.effort).trim() === "");
  const workedBy = makeWorkedBy({
    model: omittedProvenance && dispatched ? dispatched.model : opts.model,
    effort: omittedProvenance && dispatched ? dispatched.effort : opts.effort,
    by,
    allowUnavailable: Boolean(ticket && opts.model != null && normalizeRouteModel(opts.model) === normalizeRouteModel(ticket.model))
  });
  let completionComment = null;
  if (opts.body != null && String(opts.body).trim()) {
    completionComment = prepareComment({ by, body: opts.body, kind: "comment", source: opts.source || "cli" });
    if (!completionComment.ok) {
      throw new Error(`completion comment ${completionComment.reason}`);
    }
  }
  return releaseTicket(slug, idOrRef, by, Object.assign({}, opts, {
    status: "done",
    workedBy,
    completionComment
  }));
}
function recordedReviewPass(ticket) {
  return Array.isArray(ticket?.comments) && ticket.comments.some((comment) => /^\s*reviewed-by\s*:\s*\S/i.test(String(comment?.body || "")));
}
function linkedReviewPass(slug, ticket) {
  if (!ticket) return false;
  return listTickets(slug).some((candidate) => (candidate.category === "review-audit" || candidate.category?.id === "review-audit" || candidate.categoryId === "review-audit") && candidate.status === "done" && Array.isArray(candidate.links) && candidate.links.some((link) => String(link?.ref || "").toUpperCase() === String(ticket.ref || "").toUpperCase()));
}
const HIGH_STAKES_REVIEW_WARNING = "high-stakes ticket integrated without a recorded review pass. Record one with a comment starting reviewed-by: <ref>, or link a completed review-audit ticket.";
const DELIVERY_COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const RELEASE_FRAGMENT_PATH_RE = /^\.release\/unreleased\/[^/]+\.md$/;
function repoUsesReleaseFragments(repo) {
  try {
    return fs.statSync(path.join(repo, ".release")).isDirectory();
  } catch (_) {
    return false;
  }
}
function shippedPluginsWithoutReleaseFragment(repoPath, ref, changedPaths, fragmentExists, anyRefSatisfies) {
  const repo = String(repoPath || "").trim();
  if (!repo) return null;
  if (!repoUsesReleaseFragments(repo)) return null;
  const marketplacePath = path.join(repo, ".claude-plugin", "marketplace.json");
  if (!fs.existsSync(marketplacePath)) return null;
  const manifest = JSON.parse(fs.readFileSync(marketplacePath, "utf8"));
  const plugins = Array.isArray(manifest?.plugins) ? manifest.plugins : [];
  const changed = Array.isArray(changedPaths) ? changedPaths : [];
  const shipped = plugins.flatMap((plugin) => {
    const name = String(plugin?.name || "").trim();
    const source = String(plugin?.source || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    return name && source && !source.startsWith("../") && changed.some((changedPath) => changedPath === source || changedPath.startsWith(`${source}/`)) ? [{ name, source }] : [];
  });
  if (!shipped.length) return null;
  const fragmentPath = `.release/unreleased/${ref}.md`;
  const satisfying = anyRefSatisfies === true ? changed.filter((changedPath) => RELEASE_FRAGMENT_PATH_RE.test(String(changedPath))) : changed.filter((changedPath) => changedPath === fragmentPath);
  return satisfying.some((candidate) => fragmentExists(String(candidate))) ? null : { fragmentPath, plugins: shipped };
}
function missingReleaseFragment(repoPath, ref, changedPaths) {
  const repo = String(repoPath || "").trim();
  return shippedPluginsWithoutReleaseFragment(repo, ref, changedPaths, (fragmentPath) => fs.existsSync(path.join(repo, fragmentPath)));
}
function missingDeliveredReleaseFragment(repoPath, ref, changedPaths) {
  return shippedPluginsWithoutReleaseFragment(repoPath, ref, changedPaths, () => true, true);
}
function commitPublishedUnderReleaseTag(repoPath, commit) {
  const repo = String(repoPath || "").trim();
  const sha = String(commit || "").trim();
  if (!repo || !sha) return false;
  try {
    return execFileSync("git", ["tag", "--contains", sha], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
      stdio: "pipe"
    }).split("\n").some((line) => line.trim());
  } catch (_) {
    return false;
  }
}
function missingReleaseFragmentMessage(ref, fragmentPath, plugins) {
  return `submit: refused ${ref}; submitted range changes shipped plugin paths (${plugins.map((plugin) => plugin.source).join(", ")}) but does not include ${fragmentPath}. This repository keeps release fragments (it has a .release/ directory), so every shipped plugin change carries one. Write the fragment, then commit it, then submit again. Next time write it BEFORE your first commit so it rides along:
---
ref: ${ref}
title: <short user-facing title>
bump: patch
plugins:
${plugins.map((plugin) => `  - ${plugin.name}`).join("\n")}
---

Describe the user-facing change.`;
}
function unrecordedSanctionedCommitWarning(reason) {
  return `this commit was not recorded as sanctioned (${reason}), so further writes in this worktree may be refused until redispatch`;
}
function commitReachedRef(repo, commit, ref) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", commit, ref], {
      cwd: repo,
      windowsHide: true,
      stdio: "pipe"
    });
    return true;
  } catch (_) {
    return false;
  }
}
function ticketIntegrationTarget(slug, ticket) {
  return configLayer.resolveFrozenIntegrationTarget(slug, ticket?.dispatch?.integrationTarget || void 0);
}
function recordedDelivery(slug, ticket, commit, evidence) {
  const requestedCommit = String(commit || "").trim();
  const recordedEvidence = String(evidence || "").trim();
  if (!DELIVERY_COMMIT_RE.test(requestedCommit)) {
    return { ok: false, reason: "delivery_commit_required", message: "A hand-delivered closure requires the full or abbreviated Git commit that reached the integration branch." };
  }
  if (!recordedEvidence) return { ok: false, reason: "evidence_required" };
  const repo = readMeta(slug)?.path;
  if (!repo) return { ok: false, reason: "project_unavailable" };
  let target;
  try {
    target = ticketIntegrationTarget(slug, ticket);
    const deliveredCommit = execFileSync("git", ["rev-parse", "--verify", `${requestedCommit}^{commit}`], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
      stdio: "pipe"
    }).trim();
    const localBranchRef = `refs/heads/${target.branch}`;
    let localBranchCommit = "";
    try {
      localBranchCommit = execFileSync("git", ["rev-parse", "--verify", `${localBranchRef}^{commit}`], {
        cwd: repo,
        encoding: "utf8",
        windowsHide: true,
        stdio: "pipe"
      }).trim();
    } catch (_) {
      localBranchCommit = "";
    }
    const localRevision = localBranchCommit ? sourceRevision({
      source: `git:${target.branch}`,
      value: localBranchCommit,
      observedAt: (/* @__PURE__ */ new Date()).toISOString()
    }) : null;
    if (localRevision && commitReachedRef(repo, deliveredCommit, localRevision.value)) {
      const upstream = target.mode === "remote" ? { ref: target.upstream, reachable: commitReachedRef(repo, deliveredCommit, target.upstream) } : null;
      return { ok: true, commit: deliveredCommit, target, integrationRevision: localRevision, upstream, evidence: recordedEvidence };
    }
    const localMiss = localRevision ? `${deliveredCommit} is not reachable from ${localBranchRef}` : `${localBranchRef} does not exist in this checkout`;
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
    if (!integrationRevision) throw new Error("could not record the live remote integration revision");
    return {
      ok: true,
      commit: deliveredCommit,
      target,
      integrationRevision,
      upstream: { ref: target.upstream, reachable: true },
      evidence: recordedEvidence
    };
  } catch (error) {
    return {
      ok: false,
      reason: "delivery_not_reachable",
      message: `The recorded delivery commit is not reachable from this ticket's recorded local integration branch: ${String(error?.message || error).trim()}. A prepared ticket keeps its integration target when the board target or checkout later changes; do not merge it into another branch solely to satisfy closure. For a submitted reset or working-tree delivery, record the pinned candidate with deliveryMethod reset, working-tree, or manual after its content is present in the recorded integration working tree.`
    };
  }
}
function integrationTargetHint(target) {
  const checked = String(target?.upstream || target?.branch || "").trim();
  if (!checked) return "";
  const frozen = target?.frozenTarget?.upstream || target?.frozenTarget?.branch;
  const replaced = frozen && frozen !== checked ? ` in place of the frozen target ${frozen}` : "";
  return ` The board checked ${checked}${replaced}. If the work landed on another branch (the remote default branch after a PR branch was merged and deleted, for example), point the board at it with \`sidequest board-config --integration-branch <branch>\` (MCP board_config \`integrationBranch\`) and close again.`;
}
function pendingSubmissionDeliveryRefusal(ticket, result, target) {
  if (result?.reason === "tip_mismatch") return result;
  return Object.assign({}, result, {
    message: `${String(result?.message || `${ticket.ref} submission could not be recorded as delivered.`)}${integrationTargetHint(target)} To discard this pending candidate instead, once no landing on the target carries its work, use groomClose with \`abandonSubmission: true\`; the board records it as abandoned.`
  });
}
function clearUnclaimedDispatch(slug, idOrRef, opts) {
  const by = String(opts?.by || "").trim();
  const agentId = String(opts?.agentId || "").trim();
  const agentName = String(opts?.agentName || "").trim();
  const evidence = String(opts?.evidence || "").trim();
  if (!by) return { ok: false, reason: "identity_required" };
  if (!evidence) return { ok: false, reason: "death_evidence_required", message: "Clearing an unclaimed dispatch requires recorded terminal-agent evidence." };
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: "not_found" };
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    const state = dispatchState(ticket);
    if (!ticket || !state || !ticket.dispatchNonce || state.terminalAt) {
      const outcome = String(state?.outcome || "unknown").trim() || "unknown";
      const pendingSubmissionGuidance = pendingSubmission(ticket) ? ` This ticket has a pending submission: use groomClose with deliveryCommit when the delivered commit preserves the candidate, with landingCommits (or deliveryMethod "attested" and landingCommits) when its work landed on the target by rebase, fold, or later edits, or with abandonSubmission: true when it never landed.` : "";
      return {
        ok: false,
        reason: "no_unclaimed_dispatch",
        ticket,
        message: `${ticket?.ref || String(idOrRef)} has a terminal dispatch with observed outcome "${outcome}". recoveryEvidence does not apply to a terminal dispatch.${pendingSubmissionGuidance}`
      };
    }
    if (ticket.claim?.by) return { ok: false, reason: "claimed", ticket, claim: ticket.claim };
    if (agentId && String(state.agentId || "") !== agentId) return { ok: false, reason: "dispatch_identity_mismatch", ticket };
    if (agentName && String(state.agentName || "") !== agentName) return { ok: false, reason: "dispatch_identity_mismatch", ticket };
    const now = (/* @__PURE__ */ new Date()).toISOString();
    setDispatchTerminal(ticket, "failed", "control-plane-death-recovery", {
      failureShape: "observed_terminal_agent",
      deathEvidence: { by, agentId: agentId || state.agentId || null, agentName: agentName || state.agentName || null, evidence }
    });
    ticket.dispatchNonce = null;
    ticket.dispatchExecutor = null;
    const previousStatus = ticket.status;
    if (!pendingSubmission(ticket)) ticket.status = "todo";
    if (ticket.status !== previousStatus) ticket.statusTransition = { from: previousStatus, to: ticket.status, at: now };
    stampDispatchEvent(ticket, "control-plane-death-recovery", now);
    putTicket(slug, ticket);
    queueEventNotification(slug, ticket, ticket.lastEventType, ticket.lastEventSource);
    return { ok: true, ticket };
  });
}
function unconsumedPreparedDispatch(ticket, state) {
  return Boolean(
    ticket && state && state.outcome === "prepared" && !state.terminalAt && !state.launchedAt && !state.boundAt && !state.claimedAt && !state.agentId && !(ticket.claim && ticket.claim.by) && !ticket.checkpoint && !pendingSubmission(ticket) && ticket.dispatchNonce
  );
}
function abandonUnconsumedPreparedDispatchForGrooming(slug, idOrRef) {
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: "not_found" };
  return withTicketLock(slug, found.id, () => {
    const ticket = getTicket(slug, found.id);
    if (!ticket) return { ok: false, reason: "not_found" };
    const state = dispatchState(ticket);
    if (!unconsumedPreparedDispatch(ticket, state)) return { ok: true, ticket, abandoned: false };
    setDispatchTerminal(ticket, "abandoned", "control-plane-grooming-prepared-abandonment", {
      slug,
      failureShape: "unconsumed_prepared_dispatch_abandoned"
    });
    ticket.dispatchNonce = null;
    ticket.dispatchExecutor = null;
    stampDispatchEvent(ticket, "control-plane-grooming-prepared-abandonment");
    putTicket(slug, ticket);
    return { ok: true, ticket, abandoned: true };
  });
}
function prMergeDelivery(ticket) {
  const integration = ticket?.submission?.integration;
  if (integration?.mode !== "pr" || !integration.deliveryCommit || !integration.pr?.mergeCommit) return null;
  return {
    commit: integration.deliveryCommit,
    targetBranch: integration.targetBranch,
    targetRef: integration.targetUpstream,
    integrationRevision: { source: "git", value: integration.resultingHead || integration.deliveryCommit },
    evidence: integration.evidence || integration.pr.url,
    pr: { number: integration.pr.number, url: integration.pr.url }
  };
}
function completeTicketAsControlPlane(slug, idOrRef, opts) {
  opts = opts || {};
  const purpose = String(opts.purpose || "").trim();
  if (!["grooming", "integration", "delivery"].includes(purpose)) {
    throw new Error('control-plane completion requires purpose "grooming", "integration", or "delivery".');
  }
  let ticket = getTicket(slug, idOrRef);
  if (!ticket) return { ok: false, reason: "not_found" };
  if (purpose === "grooming") {
    const abandoned = abandonUnconsumedPreparedDispatchForGrooming(slug, ticket.id);
    if (!abandoned.ok) return abandoned;
    ticket = abandoned.ticket;
  }
  const state = dispatchState(ticket);
  if (purpose === "grooming") {
    if (ticket.claim && ticket.claim.by && !claimReclaimable(ticket) || ticket.dispatchNonce || state && !state.terminalAt) {
      const holder = ticket.claim && ticket.claim.by ? String(ticket.claim.by) : "<claim holder>";
      return {
        ok: false,
        reason: "active_dispatch",
        message: `${ticket.ref} still has a live claim or an open dispatch, so grooming cannot close it. Release it first, then re-run this closure with the same evidence. Releasing does not discard work already committed. If ${holder} is still working, ask it to release. ${forcedClaimReleaseGuidance(ticket.ref, holder)}`,
        ticket
      };
    }
  }
  if (purpose === "delivery") {
    if (ticket.claim?.by || ticket.dispatchNonce || state && !state.terminalAt) {
      return {
        ok: false,
        reason: "active_dispatch",
        message: `${ticket.ref} still has a live claim or an open dispatch, so hand delivery cannot close it. Release it first, then re-run this closure with the same evidence. Releasing does not discard work already committed. ${forcedClaimReleaseGuidance(ticket.ref, ticket.claim?.by ? String(ticket.claim.by) : void 0)}`,
        ticket
      };
    }
  }
  if (purpose === "integration" && !pendingSubmission(ticket)) {
    return {
      ok: false,
      reason: "submission_required",
      message: `${ticket.ref} has no submission to consume, so an integration closure has nothing to integrate. A submission only exists after its executor ran commit and then submit. When the work shipped outside that flow — the usual case is the orchestrator committing an executor's changes out of the shared tree after it lost its worktree — release the claim (\`sidequest release ${ticket.ref} --by <claim holder>\`) and close it as plain grooming with the shipped commit as evidence, without --integration.`,
      ticket
    };
  }
  const reason = String(opts.reason || "").trim();
  if (!reason) return { ok: false, reason: "evidence_required", ticket };
  const by = String(opts.by || "").trim();
  if (!by) return { ok: false, reason: "identity_required", ticket };
  if (purpose === "grooming" && pendingSubmission(ticket)) {
    let target;
    try {
      target = ticketIntegrationTarget(slug, ticket);
    } catch (error) {
      const frozen = ticket.dispatch?.integrationTarget;
      const frozenBranch = String((frozen && typeof frozen === "object" ? frozen.branch : frozen) || "").trim();
      if (opts.abandonSubmission !== true || !frozenBranch) {
        return { ok: false, reason: "integration_target_unavailable", ticket, message: String(error?.message || error) };
      }
      target = {
        branch: frozenBranch,
        upstream: frozen && typeof frozen === "object" ? frozen.upstream : void 0,
        mode: frozen && typeof frozen === "object" ? frozen.mode : void 0,
        unavailable: String(error?.message || error)
      };
    }
    if (opts.abandonSubmission === true) {
      const abandoned = recordAbandonedSubmission(slug, idOrRef, { target, reason });
      if (!abandoned.ok) return abandoned;
    } else {
      const deliveredSubmission = recordDeliveredSubmission(slug, idOrRef, {
        target,
        deliveryCommit: ticket.submission?.commit,
        equivalentLanding: true,
        landingCommits: opts.landingCommits,
        ...String(opts.deliveryMethod || "").trim() === "attested" ? { deliveryMethod: "attested" } : {},
        reason
      });
      if (!deliveredSubmission.ok && deliveredSubmission.reason === "tip_mismatch") return deliveredSubmission;
      if (!deliveredSubmission.ok) {
        const landed = commitScope.submissionCommitReachedIntegrationBranch(readMeta(slug)?.path || "", ticket.submission || {}, target?.branch);
        return landed ? deliveredSubmission : Object.assign({}, deliveredSubmission, {
          message: `${String(deliveredSubmission.message || `${ticket.ref} submission could not be recorded as delivered.`)}${integrationTargetHint(target)} Its candidate is not reachable from ${target?.branch || "the integration branch"}, so if it never landed (no rebase, cherry-pick, fold, or attested landing carries it) and no longer merges, close it as an abandoned submission instead: \`sidequest groom-close ${ticket.ref} --abandon-submission --reason "<evidence it never landed>"\` (MCP \`abandonSubmission: true\`).`
        });
      }
    }
  }
  let reconciledDelivery = null;
  if (purpose === "delivery" && pendingSubmission(ticket)) {
    let target;
    try {
      target = ticketIntegrationTarget(slug, ticket);
    } catch (error) {
      return { ok: false, reason: "integration_target_unavailable", ticket, message: String(error?.message || error) };
    }
    const recordedSubmission = recordDeliveredSubmission(slug, idOrRef, {
      target,
      deliveryCommit: opts.deliveryCommit,
      deliveryInteractionCommit: opts.deliveryInteractionCommit,
      deliveryMethod: opts.deliveryMethod,
      // SQ-407: a groomClose naming its delivery commit may also prove an equivalent landing.
      equivalentLanding: true,
      landingCommits: opts.landingCommits,
      reason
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
      identity: integration.deliveryIdentity
    };
  }
  const delivery = purpose === "delivery" ? reconciledDelivery || recordedDelivery(slug, ticket, opts.deliveryCommit, reason) : null;
  if (delivery && !delivery.ok) return Object.assign({ ticket }, delivery);
  const deliveredRangePaths = (() => {
    if (!delivery) return [];
    if (Array.isArray(delivery.integration?.changedPaths)) return delivery.integration.changedPaths;
    const repo = readMeta(slug)?.path || "";
    const submissionBase = String(ticket.submission?.base || "").trim();
    const head = String(delivery.commit || "").trim();
    if (!submissionBase || submissionBase === head) return commitPaths(repo, head);
    try {
      return execFileSync("git", ["diff", "--no-ext-diff", "--name-only", "-z", submissionBase, head], {
        cwd: repo,
        encoding: "utf8",
        windowsHide: true,
        stdio: "pipe"
      }).split("\0").filter(Boolean).map((file) => file.replace(/\\/g, "/"));
    } catch (_) {
      return commitPaths(repo, head);
    }
  })();
  const missingFragment = delivery && !commitPublishedUnderReleaseTag(readMeta(slug)?.path, delivery.commit) ? missingDeliveredReleaseFragment(readMeta(slug)?.path, ticket.ref, deliveredRangePaths) : null;
  if (missingFragment) return {
    ok: false,
    reason: "missing_release_fragment",
    message: missingReleaseFragmentMessage(ticket.ref, missingFragment.fragmentPath, missingFragment.plugins),
    ticket
  };
  let mergedPrDelivery = null;
  if (purpose === "integration") {
    const admitted = validateIntegrationSubmission(slug, idOrRef, { requireDeliveredWave: true });
    if (!admitted.ok) return admitted;
    mergedPrDelivery = prMergeDelivery(admitted.ticket);
  }
  const recorded = delivery;
  const advisory = purpose === "integration" && ticket.highStakes && !recordedReviewPass(ticket) && !linkedReviewPass(slug, ticket) ? HIGH_STAKES_REVIEW_WARNING : null;
  const result = completeTicket(slug, idOrRef, by, Object.assign({}, opts, {
    body: reason,
    source: `control-plane-${purpose}`,
    completionAuthority: CONTROL_PLANE_COMPLETION,
    completionProvenance: Object.assign(
      { authority: "control-plane", purpose, reason },
      recorded?.ok ? {
        delivery: {
          commit: recorded.commit,
          targetBranch: recorded.target.branch,
          targetRef: recorded.target.upstream,
          integrationRevision: recorded.integrationRevision,
          evidence: recorded.evidence,
          ...recorded.upstream ? { upstream: recorded.upstream } : {},
          ...recorded.identity ? { identity: recorded.identity } : {}
        }
      } : mergedPrDelivery ? { delivery: mergedPrDelivery } : {}
    ),
    ...recorded?.ok ? { recordedDelivery: recorded } : {}
  }));
  return advisory ? Object.assign(result, { advisory }) : result;
}
function closeTicketForGrooming(slug, idOrRef, opts) {
  return completeTicketAsControlPlane(slug, idOrRef, Object.assign({}, opts, { purpose: "grooming" }));
}
const { sweepStaleDispatches, sweepStaleClaims: sweepReclaimableClaims } = createSweeps({
  addComment,
  claimAbandonMs,
  claimIdleMs,
  claimReleaseNote,
  claimReleaseVerdict,
  dispatchState,
  expiredPreparedDispatch,
  getTicket,
  listProjects,
  listTickets,
  migrateLegacyScopeRequest,
  preparedDispatchTtlMs,
  putTicket,
  releaseTicket,
  setDispatchTerminal,
  stampDispatchEvent,
  withTicketLock
});
function minuteLabel(ms) {
  return Number.isFinite(Number(ms)) ? `${Math.round(Number(ms) / 6e4)}m` : "an unknown time";
}
function claimSkipReason(ticket, now) {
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
      kind: "release_refused",
      threshold: null,
      thresholdMs: null,
      reclaimable: verdict.kind,
      reason: `\`${claim.by}\` is reclaimable (${verdict.kind}: ${verdict.reason}) but its release did not go through. Re-run the sweep, and check whether its worktree blocked the release.`
    });
  }
  const dispatch2 = dispatchState(ticket);
  if (claimVerification(ticket)) {
    return Object.assign(base, {
      kind: "verifying",
      threshold: "abandon",
      thresholdMs: abandonThresholdMs,
      reclaimable: null,
      reason: `\`${claim.by}\` has an open verification marker, so it is governed by the ${minuteLabel(abandonThresholdMs)} unobserved-death backstop, not the ${minuteLabel(idleThresholdMs)} idle threshold. It has been board-quiet ${quiet}. A long verify run is quiet and alive.`
    });
  }
  if (dispatch2) {
    return Object.assign(base, {
      kind: "dispatched",
      threshold: "abandon",
      thresholdMs: abandonThresholdMs,
      reclaimable: null,
      reason: `\`${claim.by}\` holds a dispatched claim, so it is governed by the ${minuteLabel(abandonThresholdMs)} unobserved-death backstop, not the ${minuteLabel(idleThresholdMs)} idle threshold — that one only governs a claim with no executor dispatch. It has been board-quiet ${quiet}, which is not process liveness. To reclaim it now, the control plane must force-release it under its own identity with recorded death evidence; never release it under \`${claim.by}\`.`
    });
  }
  return Object.assign(base, {
    kind: "undispatched",
    threshold: "idle",
    thresholdMs: idleThresholdMs,
    reclaimable: null,
    reason: `\`${claim.by}\` holds an undispatched claim board-quiet for ${quiet}, under the ${minuteLabel(idleThresholdMs)} idle threshold that governs it.`
  });
}
function sweepStaleClaims(opts) {
  const result = sweepReclaimableClaims(opts);
  const accountedFor = new Set([
    ...Array.isArray(result.released) ? result.released : [],
    ...Array.isArray(result.blocked) ? result.blocked : []
  ].map((entry) => `${entry.project}\0${entry.ref}`));
  for (const entry of Array.isArray(result.blocked) ? result.blocked : []) {
    if (entry.reason) continue;
    entry.reason = entry.kind === "dirty_shared_tree" ? `its verdict said reclaim, but the shared checkout has paths changed after this dispatch baseline: ${(entry.newlyChangedPaths || entry.paths || []).join(", ") || "none"}. Commit or restore them, then sweep again.` : "its verdict said reclaim, but the shared checkout could not be inspected for uncommitted changes, so the sweep refused to release work it could not see.";
  }
  const skipped = [];
  for (const project of listProjects({ all: true })) {
    if (opts && opts.project && project.slug !== opts.project) continue;
    for (const ticket of listTickets(project.slug)) {
      if (ticket.archived || ticket.status === "done") continue;
      if (accountedFor.has(`${project.slug}\0${ticket.ref}`)) continue;
      const skip = claimSkipReason(ticket);
      if (skip) skipped.push(Object.assign({ project: project.slug, ref: ticket.ref }, skip));
    }
  }
  return Object.assign(result, {
    skipped,
    // Both thresholds, because neither one alone governs the whole board: each
    // skipped entry names which of the two applied to it.
    thresholds: { idleMs: claimIdleMs(), abandonMs: claimAbandonMs() }
  });
}
function modelMatches(ticketModel, want) {
  return !want || ticketModel === want;
}
function readyCandidates(slug, opts) {
  opts = opts || {};
  const want = opts.model ? classifyModelFilter(opts.model) : "any";
  if (want === "unknown") throw new Error(`Unknown model: ${opts.model}`);
  const category = opts.category == null ? null : String(opts.category).trim().toLowerCase();
  return listTickets(slug).filter((t) => !t.archived).filter((t) => t.status !== "done").filter((t) => t.status !== PARK_STATUS).filter((t) => !pendingSubmission(t)).filter((t) => !t.claim || claimReclaimable(t)).filter((t) => !isBlocked(slug, t)).filter((t) => modelMatches(t.model, want === "any" ? null : want)).filter((t) => !category || t.categoryId === category).sort((a, b) => {
    const pr = priorityRank(a.priority) - priorityRank(b.priority);
    if (pr !== 0) return pr;
    return String(a.createdAt).localeCompare(String(b.createdAt));
  });
}
function readyTickets(slug, opts) {
  return readyCandidates(slug, opts).filter((t) => !storedDispatchRefusal(slug, t));
}
function readyNotDispatchable(slug, opts) {
  const rows = [];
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
      ...refusal.override ? { override: refusal.override } : {}
    });
  }
  return rows;
}
function claimNext(slug, by, opts) {
  opts = opts || {};
  by = String(by || "agent");
  const want = opts.model ? classifyModelFilter(opts.model) : "any";
  if (want === "unknown") throw new Error(`Unknown model: ${opts.model}`);
  const category = opts.category == null ? null : String(opts.category).trim().toLowerCase();
  const candidates = listTickets(slug).filter((t) => !t.archived).filter((t) => t.status !== "done").filter((t) => t.status !== PARK_STATUS).filter((t) => !pendingSubmission(t)).filter((t) => !t.claim || claimReclaimable(t) || t.claim.by === by).filter((t) => !opts.priority || t.priority === String(opts.priority).toLowerCase()).filter((t) => modelMatches(t.model, want === "any" ? null : want)).filter((t) => !category || t.categoryId === category).filter((t) => opts.includeBlocked || !isBlocked(slug, t)).sort((a, b) => {
    const pr = priorityRank(a.priority) - priorityRank(b.priority);
    if (pr !== 0) return pr;
    return String(a.createdAt).localeCompare(String(b.createdAt));
  });
  for (const cand of candidates) {
    const res = claimTicket(slug, cand.id, by, { direct: !!opts.direct, reason: opts.reason, source: opts.source, sessionId: opts.sessionId });
    if (res.ok || res.reason === "direct_not_allowed" || res.reason === "direct_reason_required") return res;
  }
  return { ok: false, reason: "empty" };
}
function assignTicket(slug, idOrRef, assignee, opts) {
  opts = opts || {};
  const found = getTicket(slug, idOrRef);
  if (!found) return { ok: false, reason: "not_found" };
  return withTicketLock(slug, found.id, () => {
    const t = getTicket(slug, found.id);
    if (!t) return { ok: false, reason: "not_found" };
    t.assignee = normalizeAssignee(assignee);
    t.lastEventType = "edit";
    t.lastEventSource = opts.source ? String(opts.source) : "cli";
    t.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    putTicket(slug, t);
    return { ok: true, ticket: t };
  });
}
function claimPulse(ticket, now) {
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
    verifying: Boolean(claimVerification(ticket))
  };
}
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
  updateTicket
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
  updateStory
} = stories;
projectsLayer = createProjects({
  acquireLock,
  assetsDir,
  claimReclaimable,
  cloneCached,
  database,
  db,
  defaultAlwaysInScope,
  defaultProjectName,
  deleteCachedRow,
  ensureDir,
  fs,
  invalidateStoreCaches,
  listStories,
  listTickets,
  nearestRepoRoot,
  normalizeForHash,
  path,
  projectDir,
  putProject,
  putStory,
  putTicket,
  releaseLock,
  residentCache,
  slugify,
  sourceRevisionAdapterForPath,
  ticketsDir,
  transaction
});
warningsLayer = createWarnings({
  boardConfig,
  categoryReadOnly,
  claimReclaimable,
  coerceEffort,
  commitScope,
  contractCollisionReasons,
  dispatchReadOnly,
  dispatchState,
  execFileSync,
  fs,
  getTicket,
  integrationTarget,
  listTickets,
  normalizeContracts,
  normalizeFiles,
  normalizeRouteModel,
  overlappingScopePaths,
  path,
  pulseDispatchState,
  readMeta,
  readOnlyOverrideActive,
  spawnSync,
  ticketCategory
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
  submissionProjection
});
function externalLinkTicket(slug, idOrRef) {
  const ticket = getTicket(slug, idOrRef);
  if (!ticket) throw new Error(`no ticket "${idOrRef}"`);
  return ticket;
}
function addExternalLink(slug, idOrRef, link) {
  const ticket = externalLinkTicket(slug, idOrRef);
  const provider = String(link?.provider || "").trim().toLowerCase();
  const repo = String(link?.repo || "").trim().toLowerCase();
  const number = Number(link?.number);
  const url = String(link?.url || "").trim();
  if (provider !== "github" || !repo || !Number.isInteger(number) || number < 1 || !url) throw new Error("invalid external link");
  transaction(() => {
    database().prepare("INSERT OR IGNORE INTO external_links (ticket_id, provider, repo, number, url, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(ticket.id, provider, repo, number, url, (/* @__PURE__ */ new Date()).toISOString());
  });
  return listExternalLinks(slug, { ticketId: ticket.id }).find((row) => row.provider === provider && row.repo === repo && row.number === number);
}
function removeExternalLink(slug, idOrRef, link) {
  const ticket = externalLinkTicket(slug, idOrRef);
  const provider = String(link?.provider || "").trim().toLowerCase();
  const repo = String(link?.repo || "").trim().toLowerCase();
  const number = Number(link?.number);
  if (provider !== "github" || !repo || !Number.isInteger(number) || number < 1) throw new Error("invalid external link");
  database().prepare("DELETE FROM external_links WHERE ticket_id = ? AND provider = ? AND repo = ? AND number = ?").run(ticket.id, provider, repo, number);
  return { ok: true, ticketId: ticket.id };
}
function listExternalLinks(slug, options = {}) {
  const ticketId = options.ticketId == null ? null : externalLinkTicket(slug, options.ticketId).id;
  const rows = database().prepare(`SELECT e.ticket_id AS ticketId, t.ref AS ref, e.provider AS provider, e.repo AS repo, e.number AS number, e.url AS url, e.created_at AS createdAt FROM external_links e JOIN tickets t ON t.id = e.ticket_id WHERE t.project = ?${ticketId ? " AND e.ticket_id = ?" : ""} ORDER BY e.created_at, e.repo, e.number`).all(...ticketId ? [String(slug || ""), ticketId] : [String(slug || "")]);
  return rows.map((row) => Object.assign({}, row, { number: Number(row.number) }));
}
const GITHUB_REMOTE_HOSTS = /* @__PURE__ */ new Set(["github.com", "www.github.com", "ssh.github.com"]);
function parseGitRemote(remote) {
  const value = String(remote || "").trim();
  let match = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^/:]+)(?::\d*)?\/(.+)$/i.exec(value);
  if (match) return { host: match[2].toLowerCase(), path: match[3], ssh: /ssh/i.test(match[1]) };
  match = /^(?:[^@/:]+@)?([^/:\s]+):(?!\/\/)(.+)$/.exec(value);
  if (match) return { host: match[1].toLowerCase(), path: match[2], ssh: true };
  return null;
}
function resolveSshHostname(host) {
  const out = String(execFileSync("ssh", ["-G", host], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5e3, killSignal: "SIGKILL" }));
  const line = /^hostname\s+(\S+)\s*$/im.exec(out);
  return line ? line[1].toLowerCase() : "";
}
function githubRepoFromRemote(remote, options = {}) {
  const parsed = parseGitRemote(remote);
  if (!parsed) return { repo: null, host: "", resolvedHost: "" };
  let resolvedHost = parsed.host;
  if (!GITHUB_REMOTE_HOSTS.has(resolvedHost) && parsed.ssh && !parsed.host.startsWith("-")) {
    const resolve = typeof options.resolveSshHost === "function" ? options.resolveSshHost : resolveSshHostname;
    try {
      resolvedHost = String(resolve(parsed.host) || "").trim().toLowerCase() || parsed.host;
    } catch (_) {
      resolvedHost = parsed.host;
    }
  }
  if (!GITHUB_REMOTE_HOSTS.has(resolvedHost)) return { repo: null, host: parsed.host, resolvedHost };
  const repoPath = parsed.path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  const repo = /^[^/\s]+\/[^/\s]+$/.test(repoPath) ? repoPath.toLowerCase() : null;
  return { repo, host: parsed.host, resolvedHost };
}
function originGitHubRepo(slug, options = {}) {
  const where = readMeta(slug)?.path;
  if (!where) throw new Error(`issue: #N resolves against the project's origin remote, but board ${slug} records no project path. Pass the issue URL or owner/repo#N instead.`);
  let origin = "";
  try {
    origin = String(execFileSync("git", ["remote", "get-url", "origin"], { cwd: where, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true })).trim();
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error || "").replace(/\s+/g, " ").trim();
    throw new Error(`issue: #N could not read the origin remote in ${where}${detail ? ` (${detail})` : ""}. Pass the issue URL or owner/repo#N instead.`);
  }
  const { repo, host, resolvedHost } = githubRepoFromRemote(origin, options);
  if (repo) return repo;
  const hostNote = host && resolvedHost && resolvedHost !== host ? `; ssh host ${host} resolves to ${resolvedHost}` : "";
  throw new Error(`issue: #N needs an origin remote on github.com with an owner/repo path, but origin in ${where} is ${origin || "(empty)"}${hostNote}. Pass the issue URL or owner/repo#N instead.`);
}
function parseGitHubIssue(slug, input, options = {}) {
  const value = String(input || "").trim();
  let repo = "";
  let number = 0;
  let match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)\/?$/i.exec(value) || /^([^/\s]+\/[^/#\s]+)#(\d+)$/i.exec(value);
  if (match) {
    repo = match[1].toLowerCase();
    number = Number(match[2]);
  } else if (/^#\d+$/.test(value)) {
    repo = originGitHubRepo(slug, options);
    number = Number(value.slice(1));
  } else throw new Error("issue: expected a GitHub issue URL, owner/repo#N, or #N.");
  if (!Number.isInteger(number) || number < 1) throw new Error("issue: expected a positive issue number.");
  return { provider: "github", repo, number, url: `https://github.com/${repo}/issues/${number}` };
}
const ISSUE_IMPORT_GH_TIMEOUT_MS = 3e4;
function issueImportRefusal(reason, message, guidance) {
  return Object.assign(new Error(`${message} ${guidance}`), { reason, guidance });
}
function defaultIssueImportGh(program, arguments_) {
  return execFileSync(program, arguments_, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: ISSUE_IMPORT_GH_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 });
}
function createTicketFromIssue(slug, fields = {}, issueInput, reviewTarget, options = {}) {
  const link = parseGitHubIssue(slug, issueInput);
  const label = `${link.repo}#${link.number}`;
  const existing = listExternalLinks(slug, {}).filter((row) => row.provider === "github" && row.repo === link.repo && row.number === link.number);
  if (existing.length) {
    const owners = existing.map((row) => {
      const ticket = getTicket(slug, row.ticketId);
      return `${row.ref}${ticket ? ` (${ticket.status})` : ""}`;
    });
    throw issueImportRefusal(
      "issue_already_linked",
      `add: ${label} is already linked to ${owners.join(", ")}; no ticket was created.`,
      `Work it on ${existing[0].ref}. To relate another ticket to the same issue on purpose, file without issue and call issue_link on it.`
    );
  }
  const gh = typeof options.gh === "function" ? options.gh : defaultIssueImportGh;
  let issue = null;
  let fetchError = "";
  try {
    issue = JSON.parse(String(gh("gh", ["issue", "view", String(link.number), "--repo", link.repo, "--json", "number,state,title,body,url"])));
  } catch (error) {
    fetchError = String(error?.stderr || error?.message || error || "gh failed").replace(/\s+/g, " ").trim().slice(0, 300);
  }
  if (!issue || typeof issue !== "object" || Number(issue.number) !== link.number) {
    throw issueImportRefusal(
      "issue_fetch_failed",
      `add: could not read ${label} with gh${fetchError ? ` (${fetchError})` : ""}; no ticket was created.`,
      "Check that gh is installed and authenticated (gh auth status) and that the issue exists, then retry; or file without issue."
    );
  }
  if (String(issue.state || "").toUpperCase() !== "OPEN") {
    throw issueImportRefusal(
      "issue_closed",
      `add: ${label} is ${String(issue.state || "not open").toLowerCase()}; a closed issue is not work to import. No ticket was created.`,
      "Reopen it on GitHub first if the work is real, or file without issue."
    );
  }
  const url = typeof issue.url === "string" && issue.url.trim() ? issue.url.trim() : link.url;
  const body = String(issue.body || "").trim();
  const explicitTitle = String(fields.title || "").trim();
  const explicitDescription = String(fields.description || "").trim();
  const description = explicitDescription ? explicitDescription.includes(url) ? explicitDescription : `${explicitDescription}

GitHub issue: ${url}` : `GitHub issue: ${url}${body ? `

${body}` : ""}`;
  const created = createTicket(slug, Object.assign({}, fields, { title: explicitTitle || String(issue.title || "").trim() || label, description }), reviewTarget);
  let recorded;
  try {
    recorded = addExternalLink(slug, created.ref, link);
  } catch (error) {
    try {
      deleteTicket(slug, created.ref, { allowLiveClaimDeletion: true });
    } catch (_) {
    }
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
  withTicketLocks
};
