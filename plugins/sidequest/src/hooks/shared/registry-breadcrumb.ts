// The toolshed registry breadcrumb (~/.claude/toolshed/registry/sidequest.json): which Sidequest install is live,
// for tools that look the plugin up. It produces no session context.
//
// SQ-485: SessionStart used to launch registry-writer.js as its own node process on every start, beside
// session-start.js. Every exec on that path pays node startup and, under an Endpoint Security stall, ~15 s (SQ-478).
// session-start now checks the breadcrumb in-process and, only when it is missing or names another install or
// version, hands the write to one detached registry-writer.js child. A lock file makes that single-flight across
// concurrent starts; the write itself is atomic and idempotent, so a lost lock or a repeated write is harmless.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pluginRoot } from './paths.js';

export const SCHEMA_VERSION = 1;
// A writer that has not finished in this long is dead; the next start may take the lock over.
export const WRITER_LOCK_STALE_MS = 30 * 1000;

interface Breadcrumb {
  schemaVersion: number;
  name: string;
  version: string;
  root: string;
  capabilities: string[];
}

export interface BreadcrumbOptions {
  root?: string;
  home?: string;
  version?: string;
}

// The home the breadcrumb lives under. SIDEQUEST_REGISTRY_HOME redirects it so a test suite that runs session-start
// (every SessionStart now checks the breadcrumb) never rewrites the developer's real registry.
export function registryHome(): string {
  const override = String(process.env.SIDEQUEST_REGISTRY_HOME || '').trim();
  return override || os.homedir();
}

export function pluginVersion(root: string): string {
  const parsed: unknown = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !('version' in parsed)) throw new Error('plugin manifest has no version');
  return String((parsed as { version: unknown }).version);
}

export function registryPath(home = registryHome()): string {
  return path.join(home, '.claude', 'toolshed', 'registry', 'sidequest.json');
}

export function writerLockPath(home = registryHome()): string {
  return path.join(path.dirname(registryPath(home)), '.sidequest.writer.lock');
}

function futureSchema(file: string): boolean {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || !('schemaVersion' in value)) return false;
    const schemaVersion = (value as { schemaVersion: unknown }).schemaVersion;
    return Number.isInteger(schemaVersion) && Number(schemaVersion) > SCHEMA_VERSION;
  } catch (_) {
    return false;
  }
}

function serialized(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

function writeAtomically(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, serialized(value), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch (_) {}
  }
}

export function breadcrumb(root: string, version: string): Breadcrumb {
  return {
    schemaVersion: SCHEMA_VERSION,
    name: 'sidequest',
    version,
    root,
    capabilities: ['tickets', 'dashboard'],
  };
}

export function writeBreadcrumb(options: BreadcrumbOptions = {}): { written: boolean; reason?: string; file: string } {
  const root = options.root || pluginRoot();
  const home = options.home || registryHome();
  const version = options.version || pluginVersion(root);
  const file = registryPath(home);
  if (futureSchema(file)) return { written: false, reason: 'future-schema', file };
  writeAtomically(file, breadcrumb(root, version));
  return { written: true, file };
}

/** True when the breadcrumb already says exactly what a write would, or a newer schema owns the file. */
export function breadcrumbCurrent(options: BreadcrumbOptions = {}): boolean {
  const root = options.root || pluginRoot();
  const file = registryPath(options.home || registryHome());
  const version = options.version || pluginVersion(root);
  try {
    if (fs.readFileSync(file, 'utf8') === serialized(breadcrumb(root, version))) return true;
  } catch (_) {
    return false;
  }
  return futureSchema(file);
}

function acquireWriterLock(lockFile: string): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      return true;
    } catch (error: any) {
      if (!error || error.code !== 'EEXIST') return false;
      try {
        if (Date.now() - fs.statSync(lockFile).mtimeMs <= WRITER_LOCK_STALE_MS) return false;
        fs.rmSync(lockFile, { force: true });
      } catch (_) {
        return false;
      }
    }
  }
  return false;
}

export type EnsureOutcome = 'current' | 'spawned' | 'in-flight' | 'failed';

/**
 * Make sure the breadcrumb is current without making SessionStart wait on it: a current breadcrumb costs one file
 * read and spawns nothing; a stale or missing one is written by a detached registry-writer.js child (detached,
 * stdio ignored, unref'd) unless another start's writer already holds the lock.
 */
export function ensureBreadcrumbDetached(options: BreadcrumbOptions = {}): EnsureOutcome {
  const root = options.root || pluginRoot();
  const home = options.home || registryHome();
  try {
    if (breadcrumbCurrent({ ...options, root, home })) return 'current';
  } catch (_) {
    return 'failed';
  }
  const lockFile = writerLockPath(home);
  if (!acquireWriterLock(lockFile)) return 'in-flight';
  try {
    const child = spawn(process.execPath, [path.join(root, 'hooks', 'registry-writer.js'), '--lock', lockFile], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, SIDEQUEST_REGISTRY_HOME: home },
    });
    child.on('error', () => { try { fs.rmSync(lockFile, { force: true }); } catch (_) {} });
    child.unref();
    return 'spawned';
  } catch (_) {
    try { fs.rmSync(lockFile, { force: true }); } catch (_) {}
    return 'failed';
  }
}
