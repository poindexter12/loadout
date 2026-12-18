import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hasGlob, isInScope, normalizeScope, scopeKey, scopedPaths } from './scope-match.js';

export { isInScope, scopeKey, scopedPaths } from './scope-match.js';

type UnknownRecord = Record<string, unknown>;
type GitResult = { ok: true; value: string } | { ok: false; message: string };

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Node's default 1 MiB maxBuffer throws ENOBUFS on a shared tree with large
// untracked directories, and every working-tree inspection then refuses
// regardless of the ticket's own changes (SQ-452). workingPaths cannot scope
// git status by pathspec: its callers (unscoped and foreign-fragment checks,
// dispatch dirty baselines) need the whole tree's state.
const GIT_OUTPUT_MAX_BUFFER = 64 * 1024 * 1024;

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: GIT_OUTPUT_MAX_BUFFER });
}

function gitResult(cwd: string, args: readonly string[]): GitResult {
  try {
    return { ok: true, value: git(cwd, args).trim() };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

function patchIds(cwd: string, args: readonly string[]): GitResult {
  try {
    const patches = git(cwd, args);
    if (!patches.trim()) return { ok: true, value: '' };
    return {
      ok: true,
      value: execFileSync('git', ['patch-id', '--stable'], {
        cwd,
        encoding: 'utf8',
        input: patches,
        windowsHide: true,
        maxBuffer: GIT_OUTPUT_MAX_BUFFER,
      }).trim(),
    };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

function patchIdsForCommits(cwd: string, commits: string[]): Set<string> | null {
  const ids = new Set<string>();
  for (const commit of commits) {
    const result = patchIds(cwd, ['show', '--format=', '--no-ext-diff', commit]);
    if (!result.ok) return null;
    for (const line of result.value.split(/\r?\n/).filter(Boolean)) {
      const patchId = line.split(/\s+/)[0];
      if (patchId) ids.add(patchId);
    }
  }
  return ids;
}

function submissionAlreadyOnIntegrationBranch(cwd: string, submission: UnknownRecord): { reconciled: boolean; divergedPath?: string } {
  const commits = Array.isArray(submission.commits) ? submission.commits.filter((commit): commit is string => typeof commit === 'string' && commit.length > 0) : [];
  const changedPaths = Array.isArray(submission.changedPaths) ? submission.changedPaths.filter((file): file is string => typeof file === 'string' && file.length > 0) : [];
  const integrationBranch = String(submission.integrationBranch || submission.upstream || '').trim();
  if (!commits.length || !changedPaths.length || !integrationBranch || submission.noOp === true) return { reconciled: false };
  const submittedPatchIds = patchIdsForCommits(cwd, commits);
  if (!submittedPatchIds?.size) return { reconciled: false };
  const integrationCommits = gitResult(cwd, ['rev-list', '--no-merges', integrationBranch]);
  if (!integrationCommits.ok) return { reconciled: false };
  const integrationPatchIds = patchIdsForCommits(cwd, integrationCommits.value.split(/\r?\n/).filter(Boolean));
  if (integrationPatchIds == null || ![...submittedPatchIds].every((patchId) => integrationPatchIds.has(patchId))) return { reconciled: false };
  const differingPaths = gitResult(cwd, ['diff', '--name-only', integrationBranch, String(submission.commit), '--', ...changedPaths]);
  if (!differingPaths.ok) return { reconciled: false };
  const divergedPath = differingPaths.value.split(/\r?\n/).find(Boolean);
  return divergedPath ? { reconciled: false, divergedPath } : { reconciled: true };
}

export function repoRoot(cwd: string): string {
  return git(cwd, ['rev-parse', '--show-toplevel']).trim();
}

function filesystemPathKey(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function linkedWorktree(cwd: string): { ok: true; linked: boolean } | { ok: false; message: string } {
  const gitDir = gitResult(cwd, ['rev-parse', '--git-dir']);
  if (!gitDir.ok) return { ok: false, message: gitDir.message };
  const commonDir = gitResult(cwd, ['rev-parse', '--git-common-dir']);
  if (!commonDir.ok) return { ok: false, message: commonDir.message };
  return {
    ok: true,
    linked: filesystemPathKey(path.resolve(cwd, gitDir.value)) !== filesystemPathKey(path.resolve(cwd, commonDir.value)),
  };
}

function indexedPaths(cwd: string): string[] {
  return git(cwd, ['ls-files', '--full-name', '-z'])
    .split('\0')
    .filter(Boolean)
    .map((file) => file.replace(/\\/g, '/'));
}

function trackedPaths(cwd: string): string[] {
  const paths = indexedPaths(cwd);
  const head = gitResult(cwd, ['ls-tree', '-r', '--name-only', '-z', 'HEAD']);
  if (!head.ok) return paths;

  const seen = new Set(paths.map(scopeKey));
  for (const file of head.value.split('\0').filter(Boolean).map((entry) => entry.replace(/\\/g, '/'))) {
    if (!seen.has(scopeKey(file))) {
      seen.add(scopeKey(file));
      paths.push(file);
    }
  }
  return paths;
}

function canonicalScope(scope: string, paths: readonly string[]): string {
  const normalized = normalizeScope(scope);
  const key = scopeKey(normalized);
  const matchingPath = paths.find((file) => {
    const fileKey = scopeKey(file);
    return fileKey === key || fileKey.startsWith(`${key}/`);
  });
  return matchingPath ? matchingPath.slice(0, normalized.length) : normalized;
}

function canonicalScopedPaths(cwd: string, files: unknown): string[] {
  const paths = trackedPaths(cwd);
  return scopedPaths(files).map((scope) => canonicalScope(scope, paths));
}

function commitScopedPaths(root: string, scopes: readonly string[]): string[] {
  const tracked = trackedPaths(root);
  const changed = workingPaths(root);
  return scopes.filter((scope) => (
    hasGlob(scope)
      ? [...tracked, ...changed].some((file) => isInScope(file, [scope]))
      : fs.existsSync(path.resolve(root, scope)) || tracked.some((file) => isInScope(file, [scope]))
  ));
}

function globScopedWorkingPaths(root: string, scopes: readonly string[]): string[] {
  const globScopes = scopes.filter(hasGlob);
  return globScopes.length
    ? workingPaths(root).filter((file) => isInScope(file, globScopes))
    : [];
}

function ignoredUntrackedScope(root: string, scope: string): boolean {
  const target = path.resolve(root, scope);
  try {
    fs.lstatSync(target);
  } catch {
    return false;
  }
  if (gitResult(root, ['ls-files', '--error-unmatch', '--', scope]).ok) return false;
  return gitResult(root, ['check-ignore', '--quiet', '--no-index', '--', scope]).ok;
}

function stageableScopedPaths(root: string, scopes: readonly string[]): string[] {
  const indexed = indexedPaths(root);
  return scopes.filter((scope) => !ignoredUntrackedScope(root, scope) && (
    fs.existsSync(path.resolve(root, scope))
    || indexed.some((file) => isInScope(file, [scope]))
  ));
}

function repoRequestsSignoff(root: string): boolean {
  return ['DCO', 'CONTRIBUTING.md', 'AGENTS.md'].some((file) => {
    try {
      const content = fs.readFileSync(path.join(root, file), 'utf8');
      return /\bsigned-off-by\s*:|\bgit\s+commit\b[^\r\n]*(?:\s-s\b|\s--signoff\b)/i.test(content);
    } catch {
      return false;
    }
  });
}

export function workingPaths(cwd: string): string[] {
  const status = git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const entries = status.split('\0');
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry) continue;
    const state = entry.slice(0, 2);
    const file = entry.slice(3).replace(/\\/g, '/');
    if (file) paths.push(file);
    if (state.includes('R') || state.includes('C')) {
      const previous = entries[++index];
      if (previous) paths.push(previous.replace(/\\/g, '/'));
    }
  }
  return Array.from(new Set(paths));
}

export function ticketReleaseFragment(ticketRef: unknown): string | null {
  const ref = typeof ticketRef === 'string' ? ticketRef.trim() : '';
  return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(ref) ? `.release/unreleased/${ref}.md` : null;
}

export function foreignReleaseFragmentScopePaths(files: unknown, ticketRef: unknown): string[] {
  const ownFragment = ticketReleaseFragment(ticketRef);
  const releaseDirectory = '.release/unreleased';
  return scopedPaths(files).filter((scope) => {
    const key = scopeKey(scope);
    const ownKey = ownFragment ? scopeKey(ownFragment) : '';
    const coversReleaseDirectory = key === '.' || releaseDirectory.startsWith(`${key}/`) || key === releaseDirectory;
    const foreignFragment = key.startsWith(`${releaseDirectory}/`) && key.endsWith('.md') && key !== ownKey;
    return coversReleaseDirectory || foreignFragment;
  });
}

export function releaseFragmentOwner(fragment: unknown): string | null {
  const value = typeof fragment === 'string' ? fragment.trim().replace(/\\/g, '/') : '';
  const match = /^\.release\/unreleased\/([A-Za-z0-9][A-Za-z0-9_-]*)\.md$/.exec(value);
  return match ? (match[1] ?? null) : null;
}

type ReviewedSource = { submission?: { review?: { outcome?: unknown } | null } | null } | null | undefined;

export type ForeignReleaseFragmentDiagnosis = {
  implicitDeletions: string[];
  unlinkedRejected: string[];
};

// The commit gate admits the deletion of a release fragment owned by a `related`
// review-rejected candidate, and nothing else does. Classifying the refused
// fragments is what lets the refusal say which of the three cases a caller is in
// instead of naming an exception it cannot reach (SQ-304).
export function foreignReleaseFragmentDiagnosis(
  fragments: readonly string[],
  relatedRejectedFragments: readonly string[],
  lookupTicket: (ref: string) => ReviewedSource,
): ForeignReleaseFragmentDiagnosis {
  const related = new Set(relatedRejectedFragments.map((fragment) => scopeKey(fragment)));
  const implicitDeletions: string[] = [];
  const unlinkedRejected: string[] = [];
  for (const fragment of fragments) {
    if (related.has(scopeKey(fragment))) {
      implicitDeletions.push(fragment);
      continue;
    }
    const owner = releaseFragmentOwner(fragment);
    if (!owner) continue;
    let source: ReviewedSource = null;
    try {
      source = lookupTicket(owner);
    } catch (_) {
      source = null;
    }
    if (source?.submission?.review?.outcome === 'rejected') unlinkedRejected.push(fragment);
  }
  return { implicitDeletions, unlinkedRejected };
}

export function foreignReleaseFragmentRefusalMessage(
  operation: string,
  ticketRef: unknown,
  fragments: readonly string[],
  diagnosis: Partial<ForeignReleaseFragmentDiagnosis> = {},
): string {
  const implicitDeletions = diagnosis.implicitDeletions || [];
  const unlinkedRejected = diagnosis.unlinkedRejected || [];
  // A caller that lost the requesting ref used to render "refused undefined; only null
  // is implicitly writable", which told the reader nothing and read as a board defect
  // rather than a ruling. Name the subject generically instead of interpolating a
  // hole, so the refusal is always prose (SQ-318).
  const ref = typeof ticketRef === 'string' ? ticketRef.trim() : '';
  const subject = ref || 'the requesting ticket';
  const ownFragment = ticketReleaseFragment(ref) || 'its own .release/unreleased/<ref>.md fragment';
  const implicit = implicitDeletions.length
    ? ` Only the deletion of ${implicitDeletions.join(', ')} is admitted, implicitly at commit and without any scope grant: delete the file instead of declaring, requesting, or editing it.`
    : '';
  const linkCommands = unlinkedRejected
    .map((fragment) => `\`sidequest link ${ref || '<requesting ref>'} related ${releaseFragmentOwner(fragment)}\``)
    .join(' and ');
  const unlinked = unlinkedRejected.length
    ? ` ${unlinkedRejected.join(', ')} belongs to a review-rejected candidate that is not linked to ${subject}, so nothing about it is implicit yet: a control-plane identity must run ${linkCommands} (MCP \`link\` with verb \`related\`), after which deleting the fragment needs no scope grant.`
    : '';
  const remaining = fragments.filter((fragment) => (
    !implicitDeletions.includes(fragment) && !unlinkedRejected.includes(fragment)
  ));
  const foreign = remaining.length
    ? ` ${remaining.join(', ')} belongs to another ticket: a foreign fragment becomes deletable only once its candidate is review-rejected and its ticket is linked to ${subject} with \`related\`.`
    : '';
  return `${operation}: refused ${subject}; only ${ownFragment} is implicitly writable. Other release fragments: ${fragments.join(', ')}.${implicit}${unlinked}${foreign}`;
}

export function ticketCommitScope(effectiveFiles: unknown, declaredFiles: unknown, ticketRef: unknown): string[] {
  const scope = Array.isArray(effectiveFiles) ? effectiveFiles.slice() : [];
  const fragment = Array.isArray(declaredFiles) && declaredFiles.length ? ticketReleaseFragment(ticketRef) : null;
  return fragment && !isInScope(fragment, scope) ? [...scope, fragment] : scope;
}

export function foreignReleaseFragmentPaths(cwd: string, ticketRef: unknown, removableFragments: unknown = []): string[] {
  const ownFragment = ticketReleaseFragment(ticketRef);
  const removable = new Set(
    Array.isArray(removableFragments)
      ? removableFragments.filter((fragment): fragment is string => typeof fragment === 'string')
      : [],
  );
  return workingPaths(cwd).filter((file) => (
    file.startsWith('.release/unreleased/')
    && file.endsWith('.md')
    && file !== ownFragment
    && !(removable.has(file) && !fs.existsSync(path.join(cwd, file)))
  ));
}

export function unscopedWorkingPaths(cwd: string, files: unknown): string[] {
  return workingPaths(cwd).filter((file) => !isInScope(file, files));
}

function pathKey(value: string): string {
  const normalized = path.normalize(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function relativeScopeOutside(scope: string): boolean {
  const raw = String(scope || '').trim();
  const parts = raw.replace(/\\/g, '/').split('/');
  return path.isAbsolute(raw)
    || path.win32.isAbsolute(raw)
    || path.posix.isAbsolute(raw)
    || /^[a-z]:/i.test(raw)
    || parts.includes('..');
}

function repoRelativePath(root: string, target: string): string {
  return path.relative(root, target).replace(/\\/g, '/') || '.';
}

function inspectExistingPath(root: string, realRoot: string, target: string, inspectDescendants: boolean) {
  const relative = path.relative(root, target);
  const parts = relative ? relative.split(path.sep) : [];
  let current = root;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]!);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error: any) {
      if (error && error.code === 'ENOENT') return { ok: true, indirect: [] as string[] };
      return { ok: false, reason: 'scope_unavailable', indirect: [repoRelativePath(root, current)] };
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: 'filesystem_indirection', indirect: [repoRelativePath(root, current)] };
    }
    try {
      const expected = path.join(realRoot, ...parts.slice(0, index + 1));
      if (pathKey(fs.realpathSync.native(current)) !== pathKey(expected)) {
        return { ok: false, reason: 'filesystem_indirection', indirect: [repoRelativePath(root, current)] };
      }
    } catch {
      return { ok: false, reason: 'scope_unavailable', indirect: [repoRelativePath(root, current)] };
    }
  }

  if (!inspectDescendants || !fs.existsSync(target)) return { ok: true, indirect: [] as string[] };
  const pending = [target];
  while (pending.length) {
    const currentPath = pending.pop()!;
    let stat;
    try {
      stat = fs.lstatSync(currentPath);
      const expected = path.join(realRoot, path.relative(root, currentPath));
      if (stat.isSymbolicLink() || pathKey(fs.realpathSync.native(currentPath)) !== pathKey(expected)) {
        return { ok: false, reason: 'filesystem_indirection', indirect: [repoRelativePath(root, currentPath)] };
      }
      if (stat.isDirectory()) {
        for (const entry of fs.readdirSync(currentPath)) pending.push(path.join(currentPath, entry));
      }
    } catch {
      return { ok: false, reason: 'scope_unavailable', indirect: [repoRelativePath(root, currentPath)] };
    }
  }
  return { ok: true, indirect: [] as string[] };
}

export function validateRelativeScopes(files: unknown) {
  const scopes = scopedPaths(files);
  if (!scopes.length) return { ok: false, reason: 'missing_scope', outside: [] as string[] };
  const outside = scopes.filter(relativeScopeOutside);
  return { ok: outside.length === 0, reason: outside.length ? 'outside_scope' : null, outside };
}

export function validateScopeResolution(root: string, files: unknown, opts?: { inspectDescendants?: boolean }) {
  const relativeValidation = validateRelativeScopes(files);
  const scopes = scopedPaths(files);
  if (!relativeValidation.ok) {
    return { ...relativeValidation, indirect: [] as string[] };
  }
  const resolvedRoot = path.resolve(root);
  const outside = scopes.filter((scope) => {
    const relative = path.relative(resolvedRoot, path.resolve(resolvedRoot, ...scope.split('/')));
    return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  });
  if (outside.length) return { ok: false, reason: 'outside_scope', outside, indirect: [] as string[] };

  let realRoot;
  try {
    realRoot = fs.realpathSync.native(resolvedRoot);
  } catch {
    return { ok: false, reason: 'scope_unavailable', outside: scopes, indirect: [] as string[] };
  }
  for (const scope of scopes) {
    const target = path.resolve(resolvedRoot, ...scope.split('/'));
    const inspected = inspectExistingPath(resolvedRoot, realRoot, target, opts?.inspectDescendants === true);
    if (!inspected.ok) {
      return { ok: false, reason: inspected.reason, outside: [] as string[], indirect: inspected.indirect };
    }
  }
  return { ok: true, reason: null, outside: [] as string[], indirect: [] as string[] };
}

export function commitPaths(cwd: string, commit: string): string[] {
  return git(cwd, ['diff-tree', '--root', '--no-commit-id', '-r', '--name-only', '-z', commit])
    .split('\0')
    .filter(Boolean)
    .map((file) => file.replace(/\\/g, '/'));
}

export function rangePaths(cwd: string, commits: readonly string[]): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const commit of commits) {
    for (const file of commitPaths(cwd, commit)) {
      const key = scopeKey(file);
      if (!seen.has(key)) {
        seen.add(key);
        paths.push(file);
      }
    }
  }
  return paths;
}

function validatePaths(files: unknown, paths: string[]) {
  const scopes = scopedPaths(files);
  if (!scopes.length) return { ok: false, reason: 'missing_scope', paths: [] as string[], outside: [] as string[] };
  const outside = paths.filter((file) => !isInScope(file, scopes));
  return { ok: outside.length === 0, reason: outside.length ? 'outside_scope' : null, paths, outside };
}

export function validateCommitScope(cwd: string, commit: string, files: unknown) {
  try {
    return validatePaths(files, commitPaths(cwd, commit));
  } catch (error) {
    return { ok: false, reason: 'git_error', paths: [] as string[], outside: [] as string[], message: errorMessage(error) };
  }
}

export function validateCommitRangeScope(cwd: string, commits: readonly string[], files: unknown) {
  try {
    return validatePaths(files, rangePaths(cwd, commits));
  } catch (error) {
    return { ok: false, reason: 'git_error', paths: [] as string[], outside: [] as string[], message: errorMessage(error) };
  }
}

function resolvedCommit(cwd: string, name: unknown): GitResult {
  return gitResult(cwd, ['rev-parse', '--verify', `${String(name || '').trim()}^{commit}`]);
}

// Remote-tracking refs (short names such as `origin/main`) whose history holds
// `commit`; empty when none does or Git cannot answer. Read-only: no fetch.
function remoteRefsContaining(cwd: string, commit: string): string[] {
  const refs = gitResult(cwd, ['for-each-ref', '--contains', commit, '--format=%(refname)', 'refs/remotes']);
  if (!refs.ok || !refs.value) return [];
  return refs.value.split(/\r?\n/)
    .map((ref) => ref.trim())
    .filter((ref) => ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD'))
    .map((ref) => ref.slice('refs/remotes/'.length));
}

function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  try {
    git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

export function submissionCommitReachedIntegrationBranch(cwd: string, submission: UnknownRecord, integrationBranchOverride?: unknown): boolean {
  if (submission.noOp === true) return false;
  const commit = String(submission.commit || '').trim();
  const integrationBranch = String(integrationBranchOverride || submission.integrationBranch || submission.upstream || '').trim();
  return Boolean(commit && integrationBranch && isAncestor(cwd, commit, integrationBranch));
}

function parentCommits(cwd: string, commit: string): string[] {
  const parents = gitResult(cwd, ['rev-list', '--parents', '-n', '1', commit]);
  return parents.ok ? parents.value.trim().split(/\s+/).slice(1).filter(Boolean) : [];
}

// git's canonical empty tree. A repository's root commit has no parent to name
// as a submission base, and the range metadata is a pair of hex object ids, so
// the empty tree stands in for "everything before this commit" — `diff-tree
// --root` already reads root commits, so the scoped paths still resolve.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function isEmptyTreeBase(value: unknown): boolean {
  return String(value || '').trim().toLowerCase() === EMPTY_TREE;
}

export function headCommit(cwd: string): string | null {
  const head = gitResult(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  return head.ok ? head.value : null;
}

export function preserveCommitRef(cwd: string, commit: unknown, gitRef: unknown, options?: { noOverwrite?: boolean }) {
  const ref = String(gitRef || '').trim();
  if (!ref) return { ok: false as const, reason: 'missing_git_ref' };
  try {
    const root = repoRoot(cwd);
    const tip = resolvedCommit(root, commit);
    if (!tip.ok) return { ok: false as const, reason: 'missing_commit', message: tip.message };
    const validRef = gitResult(root, ['check-ref-format', ref]);
    if (!validRef.ok) return { ok: false as const, reason: 'invalid_git_ref', message: validRef.message };
    if (options?.noOverwrite) {
      const existing = resolvedCommit(root, ref);
      if (existing.ok) {
        if (existing.value === tip.value) return { ok: true as const, commit: tip.value, gitRef: ref };
        return { ok: false as const, reason: 'git_ref_collision', message: `${ref} already points to ${existing.value}` };
      }
      const emptyRef = '0000000000000000000000000000000000000000';
      const created = gitResult(root, ['update-ref', '--create-reflog', ref, tip.value, emptyRef]);
      if (!created.ok) return { ok: false as const, reason: 'git_ref_collision', message: created.message };
      return { ok: true as const, commit: tip.value, gitRef: ref };
    }
    git(root, ['update-ref', '--create-reflog', ref, tip.value]);
    return { ok: true as const, commit: tip.value, gitRef: ref };
  } catch (error) {
    return { ok: false as const, reason: 'git_error', message: errorMessage(error) };
  }
}

// SQ-465: the board commit path pins the ticket's candidate ref itself, so a plain
// submit (which defaults gitRef to refs/sidequest/<ticket>) finds the commit the board
// just made instead of refusing missing_git_ref. Each new board commit is the ticket's
// current tip, so the ref follows it, with a reflog entry naming the move.
export function ticketCommitRef(ticketRef: unknown): string {
  return `refs/sidequest/${String(ticketRef || '').trim()}`;
}

export function pinTicketCommitRef(cwd: string, ticketRef: unknown, commit: unknown, options?: { noOverwrite?: boolean }) {
  if (!String(ticketRef || '').trim()) return { ok: false as const, reason: 'missing_git_ref', gitRef: '' };
  const gitRef = ticketCommitRef(ticketRef);
  const pinned = preserveCommitRef(cwd, commit, gitRef, options);
  return pinned.ok ? pinned : { ...pinned, gitRef };
}

// SQ-468: a submission is re-resolved long after submit, in the BOARD's checkout, so a
// gitRef that only names the candidate inside the executor's worktree names something else
// there. `HEAD` is the board checkout's tip, and every later integrate or groomClose refused
// tip_mismatch forever. Git keeps HEAD, the other pseudo-refs (ORIG_HEAD, FETCH_HEAD,
// MERGE_HEAD, ...), refs/worktree/*, refs/bisect/* and refs/rewritten/* per worktree, and any
// name outside refs/ (`@`, a short name, an expression such as HEAD~1) resolves through that
// worktree's HEAD or DWIM rules. A full object id is the one name outside refs/ that means
// the same commit in every checkout, so it is not worktree-relative.
const PER_WORKTREE_REF_PREFIXES = ['refs/worktree/', 'refs/bisect/', 'refs/rewritten/'];

export function worktreeRelativeGitRef(gitRef: unknown): boolean {
  const ref = String(gitRef || '').trim();
  if (!ref) return false;
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref)) return false;
  if (!ref.startsWith('refs/')) return true;
  return PER_WORKTREE_REF_PREFIXES.some((prefix) => ref.startsWith(prefix));
}

// SQ-468: the ref the board records and resolves for a candidate. A worktree-relative name is
// replaced by the ticket's own ref, created at the candidate commit when it is missing. An
// existing ticket ref is never moved here: only the board commit tool and an orchestrator
// capture waiver (SQ-456) move it, so one naming another commit is left for submissionRange to
// refuse tip_mismatch exactly as when gitRef is omitted. `cwd` is wherever the commit is
// readable: the executor's worktree at submit, the board checkout for a stored submission.
export function boardSubmissionGitRef(cwd: string, ticketRef: unknown, requested: unknown, commit: unknown) {
  const requestedRef = String(requested || '').trim();
  if (requestedRef && !worktreeRelativeGitRef(requestedRef)) return { gitRef: requestedRef };
  if (!String(ticketRef || '').trim()) return { gitRef: requestedRef };
  const gitRef = ticketCommitRef(ticketRef);
  if (!requestedRef) return { gitRef };
  const pinned = pinTicketCommitRef(cwd, ticketRef, commit, { noOverwrite: true });
  return {
    gitRef,
    replacedGitRef: requestedRef,
    pinned: pinned.ok,
    ...(pinned.ok ? {} : { pinFailure: String(('message' in pinned && pinned.message) || pinned.reason) }),
  };
}

// What a done-time caller needs before it may claim a run wrote nothing: the
// declared scope's uncommitted paths, plus the scoped paths this checkout has
// already committed past `base`. Either one means the ticket owes a submission
// rather than a closeout (SQ-923).
export function scopedWorkPending(cwd: string, files: unknown, options?: unknown) {
  const opts = isRecord(options) ? options : {};
  const scopes = scopedPaths(files);
  if (!scopes.length) return { ok: false as const, reason: 'missing_scope' };
  const baseName = String(opts.base || '').trim();
  if (!baseName) return { ok: false as const, reason: 'missing_base' };
  try {
    const root = repoRoot(cwd);
    const working = workingPaths(root).filter((file) => isInScope(file, scopes));
    const base = resolvedCommit(root, baseName);
    if (!base.ok) return { ok: false as const, reason: 'missing_base', message: base.message };
    const tip = resolvedCommit(root, 'HEAD');
    if (!tip.ok) return { ok: false as const, reason: 'missing_commit', message: tip.message };
    let committed: string[] = [];
    if (base.value !== tip.value) {
      const list = gitResult(root, ['rev-list', `${base.value}..${tip.value}`]);
      if (!list.ok) return { ok: false as const, reason: 'git_error', message: list.message };
      const commits = list.value ? list.value.split(/\r?\n/).filter(Boolean) : [];
      if (commits.length) committed = rangePaths(root, commits).filter((file) => isInScope(file, scopes));
    }
    return { ok: true as const, root, working, committed, pending: working.length > 0 || committed.length > 0 };
  } catch (error) {
    return { ok: false as const, reason: 'git_error', message: errorMessage(error) };
  }
}

// SQ-456: a resubmit whose ticket ref still names an earlier tip is refused
// tip_mismatch, and executors are guarded from writing refs/sidequest, so only
// the board can move it. `approve` is the board's judgement that the submitted
// candidate is exactly the one an orchestrator waived; this only does the Git
// half. The move is a compare-and-swap on the value it observed, so a
// concurrent writer makes it fail instead of being overwritten. A missing ref,
// an unresolvable commit, a ref already at the candidate, or a refused
// approval leaves the ref untouched for submissionRange to judge as before.
//
// SQ-520: `approve` also receives the commit the ref names now, and may return a record with a
// `basis` (waiver, descendant, rebased) that labels the reflog entry and, only then, comes back
// on the result as `approval`, so the caller can say why the ref moved.
export function repinSubmissionRef(cwd: string, gitRef: unknown, commit: unknown, approve: (tip: string, refTip: string) => unknown) {
  const ref = String(gitRef || '').trim();
  if (!ref) return { ok: true as const, moved: false as const };
  const tip = resolvedCommit(cwd, commit);
  if (!tip.ok) return { ok: true as const, moved: false as const };
  const refValue = gitResult(cwd, ['rev-parse', '--verify', '--quiet', ref]);
  const refTip = resolvedCommit(cwd, ref);
  if (!refValue.ok || !refTip.ok || refTip.value === tip.value) return { ok: true as const, moved: false as const };
  const approval = approve(tip.value, refTip.value);
  if (!approval) return { ok: true as const, moved: false as const };
  const basis = isRecord(approval) && typeof approval.basis === 'string' && approval.basis ? approval.basis : null;
  const labelled = basis ? { approval } : {};
  const label = !basis || basis === 'waiver' ? 'waived candidate' : `${basis} verified candidate`;
  const updated = gitResult(cwd, ['update-ref', '-m', `sidequest: repin ${ref} to ${label}`, ref, tip.value, refValue.value]);
  if (!updated.ok) return { ok: false as const, reason: 'git_error', message: updated.message, gitRef: ref, from: refTip.value, to: tip.value, ...labelled };
  return { ok: true as const, moved: true as const, gitRef: ref, from: refTip.value, to: tip.value, ...labelled };
}

// SQ-520: how `candidate` succeeds the commit a ticket ref names, or null when it does not.
// `descendant`: the executor committed past the pinned commit (SQ-500). `rebased`: the candidate
// carries the pinned commit's changes onto a newer base, which is what a continuation's briefing
// sync does to a retained checkpoint (SQ-519). Each commit's base is its merge-base with
// `upstream`, the integration line both were cut from. The pinned changes are replayed onto the
// candidate's base with merge-tree and must produce exactly the tree of the candidate or of one of
// its first-parent ancestors above that base (a rebased checkpoint with commits on top); when that
// replay cannot run, equal stable patch-ids of the two base..tip diffs are accepted instead. A
// rewrite that changed the content (conflict resolution, new edits) is neither, and stays a
// tip_mismatch. Read-only: nothing is written but merge-tree's own tree objects.
export function submissionRefSuccession(cwd: string, refTip: unknown, candidate: unknown, upstream?: unknown): { relation: 'descendant' | 'rebased' } | null {
  const pinned = resolvedCommit(cwd, refTip);
  const tip = resolvedCommit(cwd, candidate);
  if (!pinned.ok || !tip.ok || pinned.value === tip.value) return null;
  if (isAncestor(cwd, pinned.value, tip.value)) return { relation: 'descendant' };
  const upstreamName = String(upstream || '').trim();
  if (!upstreamName) return null;
  const line = resolvedCommit(cwd, upstreamName);
  if (!line.ok) return null;
  const oldBase = gitResult(cwd, ['merge-base', line.value, pinned.value]);
  const newBase = gitResult(cwd, ['merge-base', line.value, tip.value]);
  if (!oldBase.ok || !newBase.ok || !oldBase.value || !newBase.value) return null;
  // The pinned commit must carry work of its own, and the candidate must sit on the newer base.
  if (oldBase.value === pinned.value || newBase.value === tip.value) return null;
  if (!isAncestor(cwd, oldBase.value, newBase.value)) return null;
  const replayed = gitResult(cwd, ['merge-tree', '--write-tree', `--merge-base=${oldBase.value}`, newBase.value, pinned.value]);
  // Any first-parent commit from the new base up to the candidate may be the rebased pin, so
  // commits added on top of a rebased checkpoint are followed as well.
  const trees = gitResult(cwd, ['log', '--first-parent', '--format=%T', `${newBase.value}..${tip.value}`]);
  if (replayed.ok && trees.ok) {
    const replayedTree = replayed.value.split(/\r?\n/)[0]?.trim();
    return replayedTree && trees.value.split(/\r?\n/).map((line) => line.trim()).includes(replayedTree) ? { relation: 'rebased' } : null;
  }
  const pinnedPatch = patchIds(cwd, ['diff', '--no-ext-diff', '--binary', oldBase.value, pinned.value]);
  const candidatePatch = patchIds(cwd, ['diff', '--no-ext-diff', '--binary', newBase.value, tip.value]);
  if (!pinnedPatch.ok || !candidatePatch.ok) return null;
  const pinnedId = pinnedPatch.value.split(/\s+/)[0];
  const candidateId = candidatePatch.value.split(/\s+/)[0];
  return pinnedId && pinnedId === candidateId ? { relation: 'rebased' } : null;
}

export function submissionRange(cwd: string, options: unknown) {
  const opts = isRecord(options) ? options : {};
  const gitRef = String(opts.gitRef || '').trim();
  const upstream = String(opts.upstream || '').trim();
  const tipName = String(opts.commit || '').trim();
  if (!gitRef) return { ok: false, reason: 'missing_git_ref' };
  if (!upstream) return { ok: false, reason: 'missing_upstream' };

  const tip = resolvedCommit(cwd, tipName);
  if (!tip.ok) return { ok: false, reason: 'missing_commit', message: tip.message };
  const refTip = resolvedCommit(cwd, gitRef);
  if (!refTip.ok) return { ok: false, reason: 'missing_git_ref', message: refTip.message };
  if (tip.value !== refTip.value) return { ok: false, reason: 'tip_mismatch', tip: tip.value, refTip: refTip.value, gitRef };

  const currentUpstream = resolvedCommit(cwd, upstream);
  if (!currentUpstream.ok) return { ok: false, reason: 'missing_upstream', upstream, message: currentUpstream.message };
  const recordedUpstream = opts.upstreamCommit ? resolvedCommit(cwd, opts.upstreamCommit) : null;
  if (recordedUpstream && !recordedUpstream.ok) return { ok: false, reason: 'missing_recorded_upstream', message: recordedUpstream.message };
  if (recordedUpstream && !isAncestor(cwd, recordedUpstream.value, currentUpstream.value)) {
    return { ok: false, reason: 'expected_upstream_diverged', upstream, upstreamCommit: recordedUpstream.value, currentUpstream: currentUpstream.value };
  }

  const mergeBase = gitResult(cwd, ['merge-base', currentUpstream.value, tip.value]);
  if (!mergeBase.ok || !mergeBase.value) return { ok: false, reason: 'unrelated_history', upstream, tip: tip.value, message: mergeBase.ok ? undefined : mergeBase.message };

  const rootBase = isEmptyTreeBase(opts.base);
  const requestedBase = opts.base && !rootBase ? resolvedCommit(cwd, opts.base) : null;
  if (requestedBase && !requestedBase.ok) return { ok: false, reason: 'missing_base', message: requestedBase.message };
  const integrationBranchName = String(opts.integrationBranch || upstream).trim();
  const integrationBranch = resolvedCommit(cwd, integrationBranchName);
  // "Integrated" means on the integration line: reachable from the local
  // integration branch OR from the upstream this range is measured against
  // (SQ-431). In remote and PR delivery the upstream is `origin/<branch>`, and
  // in PR mode the board never advances the local branch, so a stale local
  // main is the normal state there. Judging only the local branch refused a
  // merged wave whose dispatch base sat on origin/main as base_not_reachable.
  const onIntegrationLine = (commit: string) => (integrationBranch.ok && isAncestor(cwd, commit, integrationBranch.value))
    || isAncestor(cwd, commit, currentUpstream.value);
  const dispatchBase = !rootBase && opts.dispatchBase ? resolvedCommit(cwd, opts.dispatchBase) : null;
  const approvedBoundaryBase = (candidate: GitResult): candidate is { ok: true; value: string } => {
    if (!candidate.ok) return false;
    if (!dispatchBase || !dispatchBase.ok) return true;
    return isAncestor(cwd, dispatchBase.value, candidate.value) && isAncestor(cwd, candidate.value, tip.value);
  };
  const baseIsOnTip = !!requestedBase && isAncestor(cwd, requestedBase.value, tip.value);
  const baseIsAfterMergeBase = !!requestedBase && isAncestor(cwd, mergeBase.value, requestedBase.value);
  const baseIsIntegrated = !!requestedBase && onIntegrationLine(requestedBase.value);
  if (requestedBase && (!baseIsOnTip || (!baseIsAfterMergeBase && !baseIsIntegrated))) {
    // Two failures share this reason and their remedies are opposite (SQ-431).
    // `behindRemote` lists remote-tracking refs that already hold the base
    // while the integration line checked here does not: the work is intact
    // and the local branch is behind, so the fix is a fast-forward, never
    // recreating the work. Without it the refusal is genuine: the commit no
    // longer descends from its base (`baseOnTip: false`), or the base is off
    // the integration line altogether.
    const behindRemote = baseIsOnTip ? remoteRefsContaining(cwd, requestedBase.value) : [];
    return {
      ok: false,
      reason: 'base_not_reachable',
      base: requestedBase.value,
      actualBase: mergeBase.value,
      upstream,
      integrationBranch: integrationBranchName,
      tip: tip.value,
      baseOnTip: baseIsOnTip,
      behindRemote,
      message: behindRemote.length
        ? `base ${requestedBase.value} is on ${behindRemote.join(', ')} but not on local ${integrationBranchName}: local ${integrationBranchName} is behind the remote. Fast-forward it and retry; do not recreate the work.`
        : baseIsOnTip
          ? `base ${requestedBase.value} is not on ${integrationBranchName}, ${upstream}, or any remote-tracking ref; the base is off the integration line.`
          : `base ${requestedBase.value} is not an ancestor of the submitted commit ${tip.value}; the range is broken.`,
    };
  }

  const allowedBaseNames = Array.isArray(opts.allowedBases) ? opts.allowedBases : null;
  const approvedBoundaryBases = new Set((allowedBaseNames || [])
    .map((name) => resolvedCommit(cwd, name))
    .filter(approvedBoundaryBase)
    .map((candidate) => candidate.value));
  // `opts.pinnedBase` is the ticket's recorded/dispatch base purely for
  // remedy diagnostics (SQ-184) — deliberately independent of `dispatchBase`
  // above, which also drives allowedBases/effectiveBase selection and is
  // sometimes withheld on purpose (e.g. isolated-worktree dispatches pass no
  // dispatchBase at all). A refusal's remedy must never point back at the
  // same base this check just rejected, so callers building remedy text need
  // to know whether the recorded pinned base would itself pass this check if
  // resubmitted as-is right now — independent of whatever base, if any, was
  // actually supplied on this call.
  const pinnedBase = !rootBase && opts.pinnedBase ? resolvedCommit(cwd, opts.pinnedBase) : null;
  const pinnedBaseKnown = !!pinnedBase && pinnedBase.ok;
  const pinnedBaseOnIntegrationBranch = pinnedBaseKnown && onIntegrationLine(pinnedBase.value);
  const dispatchBaseResubmittable = !pinnedBaseKnown
    || pinnedBaseOnIntegrationBranch
    || approvedBoundaryBases.has(pinnedBase.value);
  if (requestedBase && requestedBase.value !== mergeBase.value && allowedBaseNames) {
    if (!baseIsIntegrated && !approvedBoundaryBases.has(requestedBase.value)) {
      return {
        ok: false,
        reason: 'unrecognized_base',
        base: requestedBase.value,
        actualBase: mergeBase.value,
        upstream,
        tip: tip.value,
        approvedBases: [...approvedBoundaryBases],
        dispatchBaseResubmittable,
        message: 'explicit base must be on the integration branch or match a validated submitted ticket boundary',
      };
    }
  }

  let effectiveBase = requestedBase ? requestedBase.value : mergeBase.value;
  if (!requestedBase && dispatchBase) {
    const dispatchBaseIsOnTip = dispatchBase.ok && isAncestor(cwd, dispatchBase.value, tip.value);
    const dispatchBaseIsAfterMergeBase = dispatchBase.ok && isAncestor(cwd, mergeBase.value, dispatchBase.value);
    const dispatchBaseIsIntegrated = dispatchBase.ok && onIntegrationLine(dispatchBase.value);
    if (dispatchBaseIsOnTip && (dispatchBaseIsAfterMergeBase || dispatchBaseIsIntegrated)) {
      effectiveBase = dispatchBase.value;
    }
  }
  if (!requestedBase && !rootBase && Array.isArray(opts.baseCandidates) && opts.baseCandidates.length) {
    const candidates = new Set<string>();
    for (const name of opts.baseCandidates) {
      const candidate = resolvedCommit(cwd, name);
      if (approvedBoundaryBase(candidate)
        && isAncestor(cwd, effectiveBase, candidate.value)
        && isAncestor(cwd, candidate.value, tip.value)) {
        candidates.add(candidate.value);
      }
    }
    if (candidates.size) {
      const history = gitResult(cwd, ['rev-list', '--reverse', `${effectiveBase}..${tip.value}`]);
      if (!history.ok) return { ok: false, reason: 'git_error', message: history.message };
      for (const commit of history.value.split(/\r?\n/).filter(Boolean)) {
        if (candidates.has(commit)) effectiveBase = commit;
      }
    }
  }

  let commits: string[];
  let rootCommit = false;
  let noOp = false;
  if (rootBase) {
    // Re-validating a stored root-commit submission: there is no parent range to
    // walk, so confirm the tip really is parentless and take the commit itself.
    if (parentCommits(cwd, tip.value).length) {
      return { ok: false, reason: 'base_not_reachable', base: EMPTY_TREE, actualBase: mergeBase.value, upstream, tip: tip.value };
    }
    rootCommit = true;
    effectiveBase = EMPTY_TREE;
    commits = [tip.value];
  } else {
    const commitList = gitResult(cwd, ['rev-list', '--reverse', `${effectiveBase}..${tip.value}`]);
    if (!commitList.ok) return { ok: false, reason: 'git_error', message: commitList.message };
    commits = commitList.value ? commitList.value.split(/\r?\n/).filter(Boolean) : [];
    // An empty range does not mean nothing was done — it means the tip is not
    // AHEAD of the integration branch, which is what happens whenever the scoped
    // commit IS the branch tip: a greenfield repo whose first commit is the board
    // commit, or a shared-tree dispatch whose commit advanced main. Merge-base and
    // tip are then the same commit. Recover the way the orchestrator did by hand,
    // submitting against the tip's own parent (SQ-923).
    if (!commits.length && requestedBase && requestedBase.value === tip.value) {
      noOp = true;
    }
    if (!commits.length && !noOp && !requestedBase && effectiveBase === tip.value) {
      const tipParents = parentCommits(cwd, tip.value);
      rootCommit = tipParents.length === 0;
      effectiveBase = rootCommit ? EMPTY_TREE : tipParents[0]!;
      commits = [tip.value];
    }
    if (!commits.length && !noOp) return { ok: false, reason: 'empty_range', base: effectiveBase, tip: tip.value };
  }

  try {
    return {
      ok: true,
      base: effectiveBase,
      commit: tip.value,
      gitRef,
      upstream,
      upstreamCommit: currentUpstream.value,
      commits,
      changedPaths: rangePaths(cwd, commits),
      ...(noOp ? { noOp: true } : {}),
    };
  } catch (error) {
    return { ok: false, reason: 'git_error', message: errorMessage(error) };
  }
}

// SQ-468: a stored range refusal names the repository it resolved refs in and, when the stored
// gitRef was worktree-relative, both that ref and the ticket ref checked in its place, so a
// tip_mismatch reads as the ref problem it is.
function withStoredGitRef<T extends { ok: boolean }>(range: T, cwd: string, boardRef: { gitRef: string; replacedGitRef?: string; pinFailure?: string }): T {
  if (range.ok) return range;
  return Object.assign({}, range, {
    repo: cwd,
    ...(boardRef.replacedGitRef
      ? { gitRef: boardRef.gitRef, storedGitRef: boardRef.replacedGitRef, ...(boardRef.pinFailure ? { pinFailure: boardRef.pinFailure } : {}) }
      : {}),
  });
}

export function validateStoredSubmissionRange(cwd: string, submissionValue: unknown, ticketRef?: unknown, integrationBranchOverride?: unknown) {
  const submission = isRecord(submissionValue) ? submissionValue : {};
  const candidateReachedIntegration = submissionCommitReachedIntegrationBranch(cwd, submission, integrationBranchOverride);
  // SQ-468: a submission stored before submit normalized worktree-relative refs still carries
  // one (spec-graph SQ-156 stored HEAD). Validate against the ticket's own ref instead, pinned
  // here to the submitted commit when the board repository has the object and the ref is unset.
  const storedGitRef = String(submission.gitRef || '').trim();
  const boardRef = worktreeRelativeGitRef(storedGitRef)
    ? boardSubmissionGitRef(cwd, ticketRef, storedGitRef, submission.commit)
    : { gitRef: storedGitRef };
  const range = withStoredGitRef(submissionRange(cwd, {
    commit: submission.commit,
    gitRef: boardRef.gitRef,
    upstream: submission.upstream,
    upstreamCommit: submission.upstreamCommit,
    integrationBranch: submission.integrationBranch,
    base: submission.base,
  }), cwd, boardRef);
  const reconciliation = candidateReachedIntegration
    ? { reconciled: true }
    : !range.ok && range.reason === 'expected_upstream_diverged'
      ? submissionAlreadyOnIntegrationBranch(cwd, submission)
      : { reconciled: false };
  if (!range.ok && !reconciliation.reconciled) {
    if (reconciliation.divergedPath) {
      return Object.assign({}, range, {
        reason: 'reconciled_path_diverged',
        divergedPath: reconciliation.divergedPath,
        message: `submitted path diverged at integration tip: ${reconciliation.divergedPath}`,
      });
    }
    return range;
  }
  const reconciled = reconciliation.reconciled;
  const storedCommits = Array.isArray(submission.commits) ? submission.commits : [];
  const storedPaths = Array.isArray(submission.changedPaths) ? submission.changedPaths : [];
  const rangeNoOp = reconciled ? false : 'noOp' in range && range.noOp === true;
  const rangeCommits = reconciled ? storedCommits : 'commits' in range && Array.isArray(range.commits) ? range.commits : [];
  const rangeChangedPaths = reconciled ? storedPaths : 'changedPaths' in range && Array.isArray(range.changedPaths) ? range.changedPaths : [];
  if (Boolean(submission.noOp) !== rangeNoOp) {
    return Object.assign({}, range, { ok: false, reason: 'no_op_changed', storedNoOp: Boolean(submission.noOp) });
  }
  if (storedCommits.length && JSON.stringify(storedCommits) !== JSON.stringify(rangeCommits)) {
    return Object.assign({}, range, { ok: false, reason: 'range_changed', storedCommits });
  }
  if (storedPaths.length && JSON.stringify(storedPaths) !== JSON.stringify(rangeChangedPaths)) {
    return Object.assign({}, range, { ok: false, reason: 'changed_paths_changed', storedPaths });
  }
  const admittedScope = scopedPaths(submission.admittedScope);
  if (!admittedScope.length) {
    return Object.assign({}, range, {
      ok: false,
      reason: 'missing_scope_snapshot',
      message: 'submission has no admitted scope snapshot; re-submit it, or close with the explicit legacy-scope override and a recorded reason.',
    });
  }
  const submissionScope = ticketCommitScope(admittedScope, admittedScope, ticketRef);
  const scopeValidation = validatePaths(submissionScope, rangeChangedPaths);
  if (!scopeValidation.ok) return Object.assign({}, range, scopeValidation, { admittedScope });
  return Object.assign({}, range, {
    ok: true,
    commits: rangeCommits,
    changedPaths: rangeChangedPaths,
    admittedScope,
    ...(reconciled ? { reconciled: true } : {}),
  });
}

// A declared scope entry is handed to Git as a pathspec, so a directory entry stages
// and commits every changed path beneath it. When an auto-approved widening turns one
// requested test file into its enclosing test root, that pathspec sweeps up work the
// ticket never touched: another live claim's uncommitted file, or dirt that predates
// the dispatch. `unscopedWorkingPaths` cannot see it, because the swept paths are
// inside the scope, not outside it. Subtracting them as `:(exclude)` pathspecs on both
// the add and the commit keeps a foreign staged path staged, a foreign untracked file
// untracked, and a foreign deletion uncommitted, without narrowing the ticket's own
// paths (SQ-276).
export function commitScopedExclusions(scopes: readonly string[], excludePaths: unknown): string[] {
  return scopedPaths(excludePaths).filter((file) => isInScope(file, scopes));
}

type CommitScopedOptions = { excludePaths?: unknown };

export function commitScoped(cwd: string, message: unknown, files: unknown, options?: CommitScopedOptions) {
  const scopes = scopedPaths(files);
  if (!scopes.length) return { ok: false, reason: 'missing_scope' };
  try {
    const root = repoRoot(cwd);
    const resolution = validateScopeResolution(root, scopes);
    if (!resolution.ok) return resolution;
    const canonicalScopes = canonicalScopedPaths(root, scopes);
    const commitScopes = commitScopedPaths(root, canonicalScopes);
    const missingScopes = canonicalScopes.filter((scope) => !commitScopes.includes(scope));
    const unscopedPaths = unscopedWorkingPaths(root, scopes);
    const excludedPaths = commitScopedExclusions(canonicalScopes, options?.excludePaths);
    if (!commitScopes.length) {
      return { ok: false, reason: 'no_existing_scope', missingScopes, unscopedPaths, excludedPaths };
    }
    // Every changed path under the pathspec being foreign makes `git commit --only`
    // exit 1 with empty stderr, which would surface as a contentless `git_error`.
    // Name that case instead, so the refusal can say whose work it refused to take.
    if (excludedPaths.length) {
      const ownChanges = workingPaths(root)
        .filter((file) => isInScope(file, commitScopes) && !isInScope(file, excludedPaths));
      if (!ownChanges.length) {
        return { ok: false, reason: 'no_own_changes', missingScopes, unscopedPaths, excludedPaths };
      }
    }
    const excludePathspecs = excludedPaths.map((file) => `:(exclude)${file}`);
    const concreteGlobPaths = globScopedWorkingPaths(root, commitScopes);
    const directScopes = commitScopes.filter((scope) => !hasGlob(scope));
    const stageableScopes = [...new Set([...stageableScopedPaths(root, directScopes), ...concreteGlobPaths])];
    const committableScopes = [...new Set([
      ...directScopes.filter((scope) => !ignoredUntrackedScope(root, scope)),
      ...concreteGlobPaths.filter((scope) => !ignoredUntrackedScope(root, scope)),
    ])];
    if (stageableScopes.length) git(root, ['add', '--all', '--', ...stageableScopes, ...excludePathspecs]);
    const commitArgs = ['commit', '--only'];
    if (repoRequestsSignoff(root)) commitArgs.push('--signoff');
    git(root, [...commitArgs, '-m', String(message || ''), '--', ...committableScopes, ...excludePathspecs]);
    const commit = git(root, ['rev-parse', 'HEAD']).trim();
    const validation = validateCommitScope(root, commit, scopes);
    return Object.assign({ commit, missingScopes, unscopedPaths, excludedPaths }, validation);
  } catch (error) {
    return { ok: false, reason: 'git_error', message: errorMessage(error) };
  }
}
