import './_temp-cleanup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// SQ-530: issue_link `#N` resolves owner/repo from the project's origin remote. It used to accept only
// a remote whose text contained github.com, so an SSH Host alias (git@personal-github:owner/repo.git)
// was refused as "requires an origin GitHub remote" although the alias points at github.com.

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-issue-shorthand-'));
const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-issue-shorthand-project-'));
process.env.SIDEQUEST_HOME = HOME;
process.env.CLAUDE_PROJECT_DIR = PROJECT;
execFileSync('git', ['init', '-b', 'main'], { cwd: PROJECT });
execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:Owner/Repo.git'], { cwd: PROJECT });
const store = require('../lib/store.js');
const meta = store.ensureProject(PROJECT);

function setOrigin(url: string) {
  execFileSync('git', ['remote', 'set-url', 'origin', url], { cwd: PROJECT });
}

// A stub `ssh` on PATH answers `ssh -G <host>` the way OpenSSH does: the alias maps to github.com,
// any other host resolves to itself or to the mapping given.
function withStubSsh<T>(hosts: Record<string, string>, run: () => T): T {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-issue-shorthand-bin-'));
  const cases = Object.entries(hosts).map(([alias, real]) => `  ${alias}) echo "hostname ${real}" ;;`).join('\n');
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\n[ "$1" = "-G" ] || exit 255\ncase "$2" in\n${cases}\n  *) echo "hostname $2" ;;\nesac\necho "port 22"\n`, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previous}`;
  try {
    return run();
  } finally {
    process.env.PATH = previous;
  }
}

test('#N resolves owner/repo from an SSH github.com origin', () => {
  setOrigin('git@github.com:Owner/Repo.git');
  const issue = store.parseGitHubIssue(meta.slug, '#21');
  assert.deepEqual(issue, { provider: 'github', repo: 'owner/repo', number: 21, url: 'https://github.com/owner/repo/issues/21' });
});

test('#N resolves owner/repo from ssh://, https:// and trailing-slash GitHub origins', () => {
  for (const url of ['ssh://git@github.com/Owner/Repo.git', 'ssh://git@ssh.github.com:443/Owner/Repo.git', 'https://github.com/Owner/Repo', 'https://github.com/Owner/Repo.git/']) {
    setOrigin(url);
    assert.equal(store.parseGitHubIssue(meta.slug, '#7').repo, 'owner/repo', url);
  }
});

test('#N resolves an SSH host alias that ssh config maps to github.com (the SQ-530 reproduction)', () => {
  setOrigin('git@personal-github:poindexter12/loadout.git');
  const issue = withStubSsh({ 'personal-github': 'github.com' }, () => store.parseGitHubIssue(meta.slug, '#21'));
  assert.equal(issue.repo, 'poindexter12/loadout');
  assert.equal(issue.url, 'https://github.com/poindexter12/loadout/issues/21');
});

test('#N refuses an SSH alias that resolves off GitHub and names the path, remote and resolved host', () => {
  setOrigin('git@work-git:team/app.git');
  assert.throws(
    () => withStubSsh({ 'work-git': 'gitlab.example.com' }, () => store.parseGitHubIssue(meta.slug, '#3')),
    (error: any) => error.message.includes(PROJECT)
      && error.message.includes('git@work-git:team/app.git')
      && error.message.includes('resolves to gitlab.example.com')
      && /Pass the issue URL or owner\/repo#N/.test(error.message),
  );
});

test('#N refuses a non-GitHub https origin without consulting ssh', () => {
  setOrigin('https://gitlab.com/team/app.git');
  const calls: string[] = [];
  assert.throws(
    () => store.parseGitHubIssue(meta.slug, '#3', { resolveSshHost: (host: string) => { calls.push(host); return host; } }),
    (error: any) => error.message.includes(PROJECT) && error.message.includes('https://gitlab.com/team/app.git'),
  );
  assert.deepEqual(calls, []);
});

test('#N with no origin remote names the path it looked in', () => {
  execFileSync('git', ['remote', 'remove', 'origin'], { cwd: PROJECT });
  try {
    assert.throws(
      () => store.parseGitHubIssue(meta.slug, '#3'),
      (error: any) => error.message.includes(`could not read the origin remote in ${PROJECT}`),
    );
  } finally {
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:Owner/Repo.git'], { cwd: PROJECT });
  }
});

test('githubRepoFromRemote parses remote forms and only trusts GitHub hosts', () => {
  const alias = (host: string) => (host === 'gh-alias' ? 'github.com' : host);
  const cases: Array<[string, string | null]> = [
    ['git@github.com:Owner/Repo.git', 'owner/repo'],
    ['git@gh-alias:Owner/Repo.git', 'owner/repo'],
    ['ssh://git@gh-alias/Owner/Repo', 'owner/repo'],
    ['git@gitlab.com:owner/repo.git', null],
    ['https://example.com/github.com/owner/repo', null],
    ['git@github.com:owner/repo/extra.git', null],
    ['/srv/git/repo.git', null],
    ['', null],
  ];
  for (const [remote, expected] of cases) {
    assert.equal(store.githubRepoFromRemote(remote, { resolveSshHost: alias }).repo, expected, remote);
  }
});
