'use strict';

const { isSafeBranchName, normalizeDeliveryChannel: normalizeDeliveryChannelRecord, resolveDeliveryChannel } = require('../kernel/pr-delivery.js');
const { landedRemoteFromTarget, liveRemoteBranch, liveRemoteDefaultBranch } = require('./landed-authority.js');

const DEFAULT_NOT_INTEGRATED_SALVAGE_AGE_HOURS = 7 * 24;
const DEFAULT_WORKTREE_RECOVERY_RETENTION_AGE_HOURS = 14 * 24;
const DEFAULT_WORKTREE_RECOVERY_RETENTION_MAX_PER_AGENT = 3;

function createConfig({ DEFAULT_INTEGRATION_VERIFY_TIMEOUT_MS, DELIVERY_MODES, execFileSync, fs, getProjectCategories, isTrackedBuildOutput, packageBuildOutputs, packageRootForScope, path, projectRoutingProfile, readMeta, routingProfileEntries, MAX_INTEGRATION_VERIFY_TIMEOUT_MS, WORKTREE_SETUP_MAX_LENGTH, withMetaLock, putProject }: any) {
function defaultProjectName(absPath?: any) {
  return path.basename(path.resolve(absPath)) || 'project';
}

function normalizeAlwaysInScope(paths?: any) {
  if (!Array.isArray(paths)) throw new Error('alwaysInScope must be an array of repo-relative paths.');
  const seen = new Set();
  const normalized: any[] = [];
  for (const value of paths) {
    const item = String(value || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const relative = item.replace(/\/+$/, '');
    if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
      throw new Error(`alwaysInScope path must stay inside the board repo: ${value}`);
    }
    const key = process.platform === 'win32' ? relative.toLowerCase() : relative;
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(item);
    }
  }
  return normalized;
}

function normalizeReadOnlyDeniedTools(value?: any) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('readOnlyDeniedTools must be an array of tool patterns.');
  const seen = new Set();
  const normalized: any[] = [];
  for (const entry of value) {
    const pattern = String(entry || '').trim();
    if (!pattern) throw new Error('readOnlyDeniedTools entries must be non-empty tool patterns.');
    if (!pattern.startsWith('mcp__')) throw new Error(`readOnlyDeniedTools patterns must target MCP tools: ${entry}`);
    if (!seen.has(pattern)) {
      seen.add(pattern);
      normalized.push(pattern);
    }
  }
  return normalized;
}

function normalizeGeneratedPairPath(value?: any, name?: any) {
  const item = String(value || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!item || item === '..' || item.startsWith('../') || path.isAbsolute(item) || item.includes('/../')) {
    throw new Error(`generatedPairs ${name} pattern must stay inside the board repo: ${value}`);
  }
  return item;
}

function normalizeGeneratedPairs(pairs?: any) {
  if (pairs == null) return [];
  if (!Array.isArray(pairs)) throw new Error('generatedPairs must be an array of { from, to } patterns.');
  const seen = new Set();
  const normalized: any[] = [];
  for (const pair of pairs) {
    if (!pair || typeof pair !== 'object' || Array.isArray(pair)) {
      throw new Error('generatedPairs entries must be { from, to } patterns.');
    }
    const from = normalizeGeneratedPairPath(pair.from, 'from');
    const to = normalizeGeneratedPairPath(pair.to, 'to');
    if ((from.match(/\*/g) || []).length !== (to.match(/\*/g) || []).length) {
      throw new Error(`generatedPairs patterns must use the same number of * placeholders: ${from} -> ${to}`);
    }
    const key = `${from}\0${to}`;
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push({ from, to });
    }
  }
  return normalized;
}

function generatedPathFor(source?: any, pair?: any) {
  const sourcePath = String(source || '').replace(/\\/g, '/');
  if (!sourcePath || sourcePath.includes('*')) return null;
  const parts = String(pair.from).split('*');
  const expression = new RegExp(`^${parts.map((part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.+)')}$`);
  const match = sourcePath.match(expression);
  if (!match) return null;
  return String(pair.to).split('*').map((part: string, index: number) => `${part}${index < match.length - 1 ? match[index + 1] : ''}`).join('');
}

function trackedGeneratedPaths(config?: any, files?: any) {
  if (!config || !config.path || !Array.isArray(config.generatedPairs) || !config.generatedPairs.length || !Array.isArray(files)) return [];
  const candidates = Array.from(new Set(files.flatMap((file: any) => config.generatedPairs.map((pair: any) => generatedPathFor(file, pair)).filter(Boolean))));
  return candidates.filter((candidate: any) => isTrackedBuildOutput(config.path, path.resolve(config.path, candidate)));
}

function relativePathWithin(root?: any, target?: any) {
  const relative = path.relative(String(root), String(target));
  if (relative === '') return '.';
  return !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.replace(/\\/g, '/') : null;
}

function derivedGeneratedPairs(config?: any, files?: any) {
  if (!config || !config.path || !Array.isArray(files)) return [];
  const pairs = new Map<string, { from: string; to: string }>();
  for (const file of files) {
    const packageRoot = packageRootForScope(config.path, file);
    if (!packageRoot) continue;
    const sourcePath = path.resolve(config.path, String(file));
    const sourceFile = relativePathWithin(config.path, sourcePath);
    if (!sourceFile) continue;
    for (const output of packageBuildOutputs(packageRoot)) {
      const sourceDirectory = String(output.sourceDirectory || '').trim();
      if (!sourceDirectory) continue;
      const sourceRoot = path.resolve(packageRoot, sourceDirectory.startsWith('src/') ? sourceDirectory : path.join('src', sourceDirectory));
      const outputRelative = relativePathWithin(sourceRoot, sourcePath);
      const sourceExtension = String(output.sourceExtension || '.ts');
      const outputExtension = String(output.outputExtension || '.js');
      if (outputRelative == null || outputRelative !== '.' && !outputRelative.endsWith(sourceExtension)) continue;
      const compiledRelative = outputRelative === '.' ? '.' : `${outputRelative.slice(0, -sourceExtension.length)}${outputExtension}`;
      const outputPath = path.resolve(packageRoot, output.directory, compiledRelative);
      const outputFile = relativePathWithin(config.path, outputPath);
      if (outputFile) pairs.set(`${sourceFile}\0${outputFile}`, { from: sourceFile, to: outputFile });
    }
  }
  return [...pairs.values()];
}

function defaultAlwaysInScope(absPath: string) {
  try {
    return fs.statSync(path.join(absPath, 'docs')).isDirectory() ? ['docs/'] : [];
  } catch (_) {
    return [];
  }
}

function normalizeDeliveryMode(mode?: any) {
  const value = String(mode || 'merge').trim().toLowerCase();
  if (!DELIVERY_MODES.includes(value)) {
    throw new Error('delivery must be "merge", "replay", or "apply".');
  }
  return value;
}

// PR delivery channel (US-3). Separate from `delivery`, which stays the git
// method. A stored value always passed this check on write.
function normalizeDeliveryChannel(value?: any) {
  const normalized = normalizeDeliveryChannelRecord(value);
  if ('code' in normalized) throw new Error(normalized.message);
  return normalized;
}

// Filtered GitHub issue mirror (SQ-98). Off unless a board turns it on, and a
// board that turns it on still has to name the labels, categories or stories
// that qualify: an empty filter mirrors nothing rather than everything.
const ISSUE_MIRROR_DEFAULT_LABEL_MAP = Object.freeze({ bug: 'bug', feature: 'enhancement' });
const ISSUE_MIRROR_LIST_MAX = 50;

function issueMirrorList(value: any, field: string) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error(`issueMirror.${field} must be an array of strings.`);
  const seen = new Set();
  const normalized: any[] = [];
  for (const entry of value) {
    const item = String(entry == null ? '' : entry).trim().toLowerCase().slice(0, 80);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    normalized.push(item);
  }
  if (normalized.length > ISSUE_MIRROR_LIST_MAX) throw new Error(`issueMirror.${field} accepts at most ${ISSUE_MIRROR_LIST_MAX} entries.`);
  return normalized;
}

function normalizeIssueMirror(value?: any) {
  if (value == null) return { enabled: false, labels: [], categories: [], stories: [], labelMap: Object.assign({}, ISSUE_MIRROR_DEFAULT_LABEL_MAP) };
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('issueMirror must be an object: { enabled, labels, categories, stories, labelMap }.');
  const labelMap: Record<string, string> = Object.assign({}, ISSUE_MIRROR_DEFAULT_LABEL_MAP);
  if (value.labelMap != null) {
    if (typeof value.labelMap !== 'object' || Array.isArray(value.labelMap)) throw new Error('issueMirror.labelMap must map a ticket label to a GitHub label.');
    for (const [key, mapped] of Object.entries(value.labelMap)) {
      const ticketLabel = String(key || '').trim().toLowerCase();
      const githubLabel = String(mapped == null ? '' : mapped).trim();
      if (!ticketLabel) continue;
      if (!githubLabel) delete labelMap[ticketLabel];
      else labelMap[ticketLabel] = githubLabel.slice(0, 80);
    }
  }
  const normalized = {
    enabled: value.enabled === true,
    labels: issueMirrorList(value.labels, 'labels'),
    categories: issueMirrorList(value.categories, 'categories'),
    stories: issueMirrorList(value.stories, 'stories'),
    labelMap,
  };
  if (normalized.enabled && !normalized.labels.length && !normalized.categories.length && !normalized.stories.length) {
    throw new Error('issueMirror.enabled needs at least one of labels, categories, or stories; an empty filter would mirror nothing.');
  }
  return normalized;
}

// The one resolver later tickets read: { mode, remote, target } with defaults
// local / origin / the board's integrationBranch. Accepts a board slug, the
// stored project meta, or a boardConfig result. Returns null for an unknown
// slug, like boardConfig.
function resolveDeliveryConfig(board?: any) {
  const source = typeof board === 'string' ? readMeta(board) : board;
  if (!source || typeof source !== 'object') return null;
  const channel = source.deliveryChannel == null ? null : normalizeDeliveryChannel(source.deliveryChannel);
  return resolveDeliveryChannel(channel, normalizeIntegrationBranch(source.integrationBranch));
}

function normalizeIntegrationMode(mode?: any) {
  const value = String(mode || 'auto').trim().toLowerCase();
  if (!['auto', 'local', 'remote'].includes(value)) {
    throw new Error('integrationMode must be "auto", "local", or "remote".');
  }
  return value;
}

function normalizeIntegrationBranch(value?: any) {
  const branch = String(value == null ? 'main' : value).trim();
  if (!branch || branch === '@' || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')
    || branch.includes('//') || branch.includes('/.') || branch.endsWith('.lock') || branch.includes('..') || branch.includes('@{') || /[\s~^:?*\[\\]/.test(branch)) {
    throw new Error('integrationBranch must be a valid Git branch name.');
  }
  return branch;
}

function normalizeWorktreeIsolation(value?: any) {
  if (value == null) return true;
  if (typeof value !== 'boolean') throw new Error('worktreeIsolation must be a boolean.');
  return value;
}

function normalizeWorktreeBase(value?: any) {
  const base = String(value == null ? 'auto' : value).trim().toLowerCase();
  if (!['auto', 'origin-main', 'local-main'].includes(base)) {
    throw new Error('worktreeBase must be "auto", "origin-main", or "local-main".');
  }
  return base;
}

function normalizeNotIntegratedSalvageAgeHours(value?: any) {
  if (value == null || value === '') return DEFAULT_NOT_INTEGRATED_SALVAGE_AGE_HOURS;
  const hours = Number(value);
  if (!Number.isInteger(hours) || hours < DEFAULT_NOT_INTEGRATED_SALVAGE_AGE_HOURS) {
    throw new Error(`notIntegratedSalvageAgeHours must be a whole number of at least ${DEFAULT_NOT_INTEGRATED_SALVAGE_AGE_HOURS} hours.`);
  }
  return hours;
}

function normalizeWorktreeRecoveryRetentionAgeHours(value?: any) {
  if (value == null || value === '') return DEFAULT_WORKTREE_RECOVERY_RETENTION_AGE_HOURS;
  const hours = Number(value);
  if (!Number.isInteger(hours) || hours < 1) {
    throw new Error('worktreeRecoveryRetentionAgeHours must be a whole number of at least 1 hour.');
  }
  return hours;
}

function normalizeWorktreeRecoveryRetentionMaxPerAgent(value?: any) {
  if (value == null || value === '') return DEFAULT_WORKTREE_RECOVERY_RETENTION_MAX_PER_AGENT;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error('worktreeRecoveryRetentionMaxPerAgent must be a whole number of at least 1.');
  }
  return count;
}

function normalizeAutoApproveTestScope(value?: any) {
  if (value == null) return true;
  if (typeof value !== 'boolean') throw new Error('autoApproveTestScope must be a boolean.');
  return value;
}

function normalizeAutoApproveScope(value?: any) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('autoApproveScope must be an array of repo-relative glob patterns.');
  const seen = new Set();
  const normalized: string[] = [];
  for (const entry of value) {
    const pattern = String(entry || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!pattern || pattern === '..' || pattern.startsWith('../') || pattern.includes('/../') || path.isAbsolute(pattern)) {
      throw new Error(`autoApproveScope pattern must stay inside the board repo: ${entry}`);
    }
    const key = process.platform === 'win32' ? pattern.toLowerCase() : pattern;
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(pattern);
    }
  }
  return normalized;
}

function normalizeWorktreeSetup(value?: any) {
  if (value == null || String(value).trim() === '') return null;
  const setup = String(value);
  if (/[\r\n]/.test(setup)) throw new Error('worktreeSetup must be a one-line command.');
  if (setup.length > WORKTREE_SETUP_MAX_LENGTH) {
    throw new Error(`worktreeSetup exceeds the ${WORKTREE_SETUP_MAX_LENGTH}-character board-config limit.`);
  }
  return setup;
}

function normalizeWorktreeDependencyPaths(value?: any) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('worktreeDependencyPaths must be an array of { path, mode } entries.');
  const seen = new Set();
  const normalized: any[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('worktreeDependencyPaths entries must be { path, mode }.');
    }
    const dependencyPath = String(entry.path || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!dependencyPath || dependencyPath === '..' || dependencyPath.startsWith('../') || dependencyPath.includes('/../') || path.isAbsolute(dependencyPath)) {
      throw new Error(`worktreeDependencyPaths path must stay inside the board repo: ${entry.path}`);
    }
    const mode = String(entry.mode || '').trim().toLowerCase();
    if (!['link', 'copy'].includes(mode)) {
      throw new Error(`worktreeDependencyPaths mode must be "link" or "copy": ${entry.mode}`);
    }
    const key = process.platform === 'win32' ? dependencyPath.toLowerCase() : dependencyPath;
    if (seen.has(key)) throw new Error(`worktreeDependencyPaths cannot configure the same path twice: ${dependencyPath}`);
    seen.add(key);
    normalized.push({ path: dependencyPath, mode });
  }
  return normalized;
}

function normalizeIntegrationVerifyTimeoutMs(value?: any) {
  if (value == null || value === '') return DEFAULT_INTEGRATION_VERIFY_TIMEOUT_MS;
  const timeoutMs = Number(value);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_INTEGRATION_VERIFY_TIMEOUT_MS) {
    throw new Error(`integrationVerifyTimeoutMs must be an integer from 1 to ${MAX_INTEGRATION_VERIFY_TIMEOUT_MS}.`);
  }
  return timeoutMs;
}

function hasOriginRemote(absPath?: any) {
  try {
    execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: absPath, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
    return true;
  } catch (_: any) {
    return false;
  }
}

function integrationBranchExists(absPath: any, ref: string) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: absPath,
      encoding: 'utf8',
      windowsHide: true,
      stdio: 'pipe',
    });
    return true;
  } catch (_: any) {
    return false;
  }
}

class IntegrationRefMissingError extends Error {
  missing: { mode: string; upstream: string; branch: string; ref: string };
  constructor(missing: { mode: string; upstream: string; branch: string; ref: string }) {
    super(`Configured integration ref "${missing.ref}" for branch "${missing.branch}" does not exist. Create or fetch it, or set integrationBranch with board-config --integration-branch <branch>.`);
    this.missing = missing;
  }
}

function integrationTarget(slug?: any, override?: any) {
  const meta = readMeta(slug);
  if (!meta) return null;
  const requested = override && typeof override === 'object' ? override : {};
  const configured = normalizeIntegrationMode(requested.mode ?? meta.integrationMode);
  const mode = configured === 'auto' ? (hasOriginRemote(meta.path) ? 'remote' : 'local') : configured;
  const branch = normalizeIntegrationBranch(requested.branch ?? (typeof override === 'string' ? override : meta.integrationBranch));
  const upstream = mode === 'local' ? branch : `origin/${branch}`;
  const ref = mode === 'local' ? `refs/heads/${branch}` : `refs/remotes/origin/${branch}`;
  if (!integrationBranchExists(meta.path, ref)) throw new IntegrationRefMissingError({ mode, upstream, branch, ref });
  return { mode, upstream, branch };
}

// SQ-383 (SQ-366 Case A): a prepared ticket keeps the integration target frozen at dispatch, and
// that target is often a PR branch the forge deletes once it merges. Closing such a ticket must not
// die on the missing ref, so a frozen target whose ref is GONE falls back to the board's current
// target (where the PR merged), and the result names the frozen target it replaced. Only a missing
// ref falls back: a malformed frozen target still throws.
//
// SQ-464: the board target can name that same deleted PR branch (a board pointed at an
// integration branch for the life of a PR), and a clone that never pruned still holds a
// refs/remotes tracking ref for a branch the forge already deleted. So a remote target counts as
// resolved only while the remote still advertises its branch (an unreachable remote is "unknown",
// never "gone"), and when every candidate names a branch the remote confirms it no longer has, the
// target is the remote's live default branch. The record keeps the target it replaced.
function liveRemoteAdvertises(repo: string, target: any) {
  const remote = landedRemoteFromTarget(target);
  if (!remote) return null;
  const live = liveRemoteBranch(repo, remote.remote, remote.branch);
  return live.ok ? { remote: remote.remote, advertised: live.advertised } : null;
}

function resolveFrozenIntegrationTarget(slug?: any, frozen?: any) {
  const repo = String(readMeta(slug)?.path || '');
  const attempts = frozen ? [frozen, undefined] : [undefined];
  const tried: any[] = [];
  let lastMissing: any = null;
  let staleTarget: any = null;
  const withEvidence = (target: any, attempt: number) => {
    if (attempt === 0 || !tried.length) return target;
    const replaced = tried[0];
    return Object.assign({}, target, {
      frozenTarget: { mode: replaced.mode, upstream: replaced.upstream, branch: replaced.branch },
      fallback: replaced.state === 'ref_missing'
        ? { reason: 'frozen_integration_ref_missing', ref: replaced.ref, detail: replaced.detail }
        : { reason: 'frozen_integration_branch_not_advertised', ref: replaced.ref, detail: replaced.detail },
    });
  };
  for (let attempt = 0; attempt < attempts.length; attempt += 1) {
    let target: any;
    try {
      target = integrationTarget(slug, attempts[attempt]);
    } catch (error: any) {
      if (!(error instanceof IntegrationRefMissingError)) throw error;
      lastMissing = error;
      tried.push(Object.assign({}, error.missing, { state: 'ref_missing', detail: error.message }));
      continue;
    }
    if (!target) return target;
    if (tried.some((entry: any) => entry.mode === target.mode && entry.branch === target.branch)) continue;
    const live = target.mode === 'remote' && repo ? liveRemoteAdvertises(repo, target) : null;
    if (!live || live.advertised) return withEvidence(target, attempt);
    if (!staleTarget) staleTarget = { target, attempt };
    tried.push({
      mode: target.mode,
      upstream: target.upstream,
      branch: target.branch,
      ref: `refs/remotes/${target.upstream}`,
      state: 'not_advertised',
      detail: `remote ${live.remote} no longer advertises refs/heads/${target.branch}, though ${`refs/remotes/${target.upstream}`} still resolves locally`,
    });
  }
  const remoteDefault = repo && tried.length ? liveDefaultIntegrationTarget(repo, tried) : null;
  if (remoteDefault) return remoteDefault;
  if (lastMissing) throw lastMissing;
  return staleTarget ? withEvidence(staleTarget.target, staleTarget.attempt) : null;
}

function liveDefaultIntegrationTarget(repo: string, tried: any[]) {
  if (!tried.every((entry: any) => entry.mode === 'remote')) return null;
  const remote = landedRemoteFromTarget(tried[0])?.remote;
  if (!remote) return null;
  // A missing tracking ref may only be unfetched: fall past it only once the remote confirms the
  // branch is gone, so a live branch is never silently replaced by the default.
  for (const entry of tried) {
    if (entry.state !== 'ref_missing') continue;
    const live = liveRemoteAdvertises(repo, entry);
    if (!live || live.advertised || live.remote !== remote) return null;
  }
  const remoteDefault = liveRemoteDefaultBranch(repo, remote);
  if (!remoteDefault.ok || !remoteDefault.branch) return null;
  const branch = remoteDefault.branch;
  if (tried.some((entry: any) => entry.branch === branch)) return null;
  const replaced = tried[0];
  const triedBranches = [...new Set(tried.map((entry: any) => entry.upstream))].join(', ');
  return {
    mode: 'remote',
    upstream: `${remote}/${branch}`,
    branch,
    frozenTarget: { mode: replaced.mode, upstream: replaced.upstream, branch: replaced.branch },
    fallback: {
      reason: 'integration_branch_not_advertised',
      ref: replaced.ref,
      defaultBranch: branch,
      tried: tried.map((entry: any) => ({ upstream: entry.upstream, state: entry.state })),
      detail: `remote ${remote} no longer advertises ${triedBranches}; resolved to its live default branch ${branch}.`,
    },
  };
}

function integrationTargetCommit(absPath: any, target: any) {
  return execFileSync('git', ['rev-parse', '--verify', `${target.upstream}^{commit}`], {
    cwd: absPath,
    encoding: 'utf8',
    windowsHide: true,
    stdio: 'pipe',
  }).trim();
}

function normalizeBoardName(value?: any) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) throw new Error('Board name cannot be empty.');
  return name;
}

function boardConfig(slug?: any) {
  const meta = readMeta(slug);
  if (!meta) return null;
  const selected = projectRoutingProfile(slug);
  if (!selected) throw new Error(`Project "${slug}" does not have a routing profile.`);
  const layer = getProjectCategories(slug);
  const byKind = Object.fromEntries(['ADD', 'OVERRIDE', 'DETACH', 'DISABLE'].map((kind?: any) => [kind, layer.rows.filter((row?: any) => row.kind === kind).length]));
  return {
    name: meta.name,
    alwaysInScope: Array.isArray(meta.alwaysInScope) ? normalizeAlwaysInScope(meta.alwaysInScope) : defaultAlwaysInScope(meta.path),
    readOnlyDeniedTools: normalizeReadOnlyDeniedTools(meta.readOnlyDeniedTools),
    generatedPairs: normalizeGeneratedPairs(meta.generatedPairs),
    integrationMode: normalizeIntegrationMode(meta.integrationMode),
    integrationBranch: normalizeIntegrationBranch(meta.integrationBranch),
    delivery: normalizeDeliveryMode(meta.delivery),
    deliveryChannel: resolveDeliveryConfig(meta),
    issueMirror: normalizeIssueMirror(meta.issueMirror),
    integrationVerifyTimeoutMs: normalizeIntegrationVerifyTimeoutMs(meta.integrationVerifyTimeoutMs),
    integrationVerifyTimeoutMaxMs: MAX_INTEGRATION_VERIFY_TIMEOUT_MS,
    worktreeIsolation: normalizeWorktreeIsolation(meta.worktreeIsolation),
    worktreeBase: normalizeWorktreeBase(meta.worktreeBase),
    notIntegratedSalvageAgeHours: normalizeNotIntegratedSalvageAgeHours(meta.notIntegratedSalvageAgeHours),
    worktreeRecoveryRetentionAgeHours: normalizeWorktreeRecoveryRetentionAgeHours(meta.worktreeRecoveryRetentionAgeHours),
    worktreeRecoveryRetentionMaxPerAgent: normalizeWorktreeRecoveryRetentionMaxPerAgent(meta.worktreeRecoveryRetentionMaxPerAgent),
    autoApproveTestScope: normalizeAutoApproveTestScope(meta.autoApproveTestScope == null ? meta.autoApprovePluginTests : meta.autoApproveTestScope),
    autoApproveScope: normalizeAutoApproveScope(meta.autoApproveScope),
    worktreeSetup: normalizeWorktreeSetup(meta.worktreeSetup),
    worktreeDependencyPaths: normalizeWorktreeDependencyPaths(meta.worktreeDependencyPaths),
    profile: {
      id: selected.profile.id,
      name: selected.profile.name,
      revision: selected.profile.revision,
      entryCount: routingProfileEntries(selected.profile.id).length,
    },
    overrides: {
      count: layer.rows.length,
      byKind,
      foreignBaseCount: layer.rows.filter((row?: any) => row.baseProfileId && row.baseProfileId !== selected.profile.id).length,
      items: layer.rows,
    },
    warnings: [...selected.warnings, ...layer.warnings],
  };
}

function setBoardConfig(slug?: any, patch?: any) {
  return withMetaLock(slug, () => {
    const meta = readMeta(slug);
    if (!meta) return { ok: false, reason: 'not_found' };
    if (!patch || typeof patch !== 'object') return { ok: true, config: boardConfig(slug) };
    if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
      meta.name = normalizeBoardName(patch.name);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'alwaysInScope')) {
      meta.alwaysInScope = normalizeAlwaysInScope(patch.alwaysInScope);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'readOnlyDeniedTools')) {
      meta.readOnlyDeniedTools = normalizeReadOnlyDeniedTools(patch.readOnlyDeniedTools);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'generatedPairs')) {
      meta.generatedPairs = normalizeGeneratedPairs(patch.generatedPairs);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'integrationMode')) {
      meta.integrationMode = normalizeIntegrationMode(patch.integrationMode);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'integrationBranch')) {
      meta.integrationBranch = normalizeIntegrationBranch(patch.integrationBranch);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'delivery')) {
      meta.delivery = normalizeDeliveryMode(patch.delivery);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'deliveryChannel')) {
      // Replaces the whole channel; null clears it back to the local default.
      if (patch.deliveryChannel == null) delete meta.deliveryChannel;
      else meta.deliveryChannel = normalizeDeliveryChannel(patch.deliveryChannel);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'issueMirror')) {
      // Replaces the whole filter; null clears it back to off with the default label map.
      if (patch.issueMirror == null) delete meta.issueMirror;
      else meta.issueMirror = normalizeIssueMirror(patch.issueMirror);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'integrationVerifyTimeoutMs')) {
      meta.integrationVerifyTimeoutMs = normalizeIntegrationVerifyTimeoutMs(patch.integrationVerifyTimeoutMs);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'worktreeIsolation')) {
      meta.worktreeIsolation = normalizeWorktreeIsolation(patch.worktreeIsolation);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'worktreeBase')) {
      meta.worktreeBase = normalizeWorktreeBase(patch.worktreeBase);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'notIntegratedSalvageAgeHours')) {
      meta.notIntegratedSalvageAgeHours = normalizeNotIntegratedSalvageAgeHours(patch.notIntegratedSalvageAgeHours);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'worktreeRecoveryRetentionAgeHours')) {
      meta.worktreeRecoveryRetentionAgeHours = normalizeWorktreeRecoveryRetentionAgeHours(patch.worktreeRecoveryRetentionAgeHours);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'worktreeRecoveryRetentionMaxPerAgent')) {
      meta.worktreeRecoveryRetentionMaxPerAgent = normalizeWorktreeRecoveryRetentionMaxPerAgent(patch.worktreeRecoveryRetentionMaxPerAgent);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'autoApproveTestScope')) {
      meta.autoApproveTestScope = normalizeAutoApproveTestScope(patch.autoApproveTestScope);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'autoApproveScope')) {
      meta.autoApproveScope = normalizeAutoApproveScope(patch.autoApproveScope);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'worktreeSetup')) {
      meta.worktreeSetup = normalizeWorktreeSetup(patch.worktreeSetup);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'worktreeDependencyPaths')) {
      meta.worktreeDependencyPaths = normalizeWorktreeDependencyPaths(patch.worktreeDependencyPaths);
    }
    const channel = resolveDeliveryConfig(meta);
    if (channel.mode === 'pr' && !isSafeBranchName(channel.target)) {
      throw new Error(`deliveryChannel mode "pr" needs a PR base branch that does not start with "-"; set deliveryChannel.target or integrationBranch (resolved target: ${JSON.stringify(channel.target)}).`);
    }
    putProject(slug, meta);
    return { ok: true, config: boardConfig(slug) };
  });
}

function effectiveScope(slug?: any, filesOrTicket?: any) {
  const ticket = Array.isArray(filesOrTicket) ? null : filesOrTicket;
  const files = Array.isArray(filesOrTicket) ? filesOrTicket : ticket?.files;
  const granted = ticket?.scopeResolution?.granted;
  const config = boardConfig(slug);
  const generatedConfig = Object.assign({ path: readMeta(slug)?.path }, config);
  const generatedPairs = [...((config && config.generatedPairs) || []), ...derivedGeneratedPairs(generatedConfig, files)];
  const paired = trackedGeneratedPaths(Object.assign({}, generatedConfig, { generatedPairs }), files);
  return Array.from(new Set([...(Array.isArray(files) ? files : []), ...(Array.isArray(granted) ? granted : []), ...((config && config.alwaysInScope) || []), ...paired]));
}


  return { defaultProjectName, normalizeAlwaysInScope, normalizeReadOnlyDeniedTools, normalizeGeneratedPairPath, normalizeGeneratedPairs, generatedPathFor, trackedGeneratedPaths, derivedGeneratedPairs, defaultAlwaysInScope, normalizeDeliveryMode, normalizeDeliveryChannel, resolveDeliveryConfig, normalizeIssueMirror, normalizeIntegrationMode, normalizeIntegrationBranch, normalizeWorktreeIsolation, normalizeWorktreeBase, normalizeNotIntegratedSalvageAgeHours, normalizeWorktreeRecoveryRetentionAgeHours, normalizeWorktreeRecoveryRetentionMaxPerAgent, normalizeAutoApproveTestScope, normalizeAutoApproveScope, normalizeWorktreeSetup, normalizeWorktreeDependencyPaths, normalizeIntegrationVerifyTimeoutMs, hasOriginRemote, integrationBranchExists, integrationTarget, resolveFrozenIntegrationTarget, integrationTargetCommit, normalizeBoardName, boardConfig, setBoardConfig, effectiveScope };
}

module.exports = { createConfig };
