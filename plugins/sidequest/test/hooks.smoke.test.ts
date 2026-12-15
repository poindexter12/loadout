import './_temp-cleanup.js';
import './_sidequest-install-fixture.js';
import './_hook-runtime.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const hooksConfiguration = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8')) as unknown;
const hookScripts = new Set<string>();

function collectHookScripts(value: unknown): void {
  if (typeof value === 'string') {
    const match = value.match(/\/hooks\/([^"']+\.js)/);
    if (match?.[1]) hookScripts.add(match[1]);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectHookScripts(item);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const item of Object.values(value)) collectHookScripts(item);
}

collectHookScripts(hooksConfiguration);

test('configured hooks all execute successfully once in the default suite', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-hooks-smoke-home-'));
  const hookRoot = path.join(__dirname, '..', 'hooks');
  const environment = { ...process.env, SIDEQUEST_HOME: home, CLAUDE_PLUGIN_ROOT: path.join(__dirname, '..') };
  for (const hookScript of hookScripts) {
    const result = spawnSync(process.execPath, [path.join(hookRoot, hookScript)], {
      cwd: path.join(__dirname, '..'),
      env: environment,
      input: '{}',
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    assert.equal(result.status, 0, `${hookScript}: ${result.error?.message ?? result.stderr}`);
  }
});

// SQ-485 (story US-10): every node process Claude Code launches on SessionStart or SessionEnd pays node startup
// and, under an Endpoint Security stall, ~15 s (SQ-478). Each event gets exactly one entrypoint; work that adds no
// session context (the registry breadcrumb) runs in-process or in a detached child, never as a second hook.
test('SessionStart and SessionEnd each launch exactly one node process', () => {
  const events = (hooksConfiguration as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> }).hooks;
  const commands = (event: string) => (events[event] || []).flatMap((group) => group.hooks.map((hook) => hook.command));
  assert.deepEqual(commands('SessionStart'), ['node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.js"']);
  assert.deepEqual(commands('SessionEnd'), ['node "${CLAUDE_PLUGIN_ROOT}/hooks/session-end.js"']);
});

test('registry-writer.js stays runnable as the detached breadcrumb writer and drops the lock it is handed', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-hooks-smoke-registry-'));
  const lock = path.join(home, 'writer.lock');
  fs.writeFileSync(lock, '1');
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'hooks', 'registry-writer.js'), '--lock', lock], {
    env: { ...process.env, SIDEQUEST_REGISTRY_HOME: home, CLAUDE_PLUGIN_ROOT: path.join(__dirname, '..') },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'toolshed', 'registry', 'sidequest.json'), 'utf8')).name, 'sidequest');
  assert.equal(fs.existsSync(lock), false);
});
