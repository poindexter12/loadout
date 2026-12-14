#!/usr/bin/env node
// Writes the toolshed registry breadcrumb. No longer registered in hooks.json (SQ-485): session-start.js checks the
// breadcrumb in-process and runs this file as a detached child only when it needs writing. `--lock <file>` names
// the single-flight lock that start took, which this writer drops when it is done.
import fs from 'node:fs';
import { writeBreadcrumb } from './shared/registry-breadcrumb.js';

export { SCHEMA_VERSION, breadcrumb, breadcrumbCurrent, ensureBreadcrumbDetached, pluginVersion, registryPath, writeBreadcrumb, writerLockPath } from './shared/registry-breadcrumb.js';

function lockArgument(): string {
  const index = process.argv.indexOf('--lock');
  return index >= 0 ? String(process.argv[index + 1] || '') : '';
}

if (require.main === module) {
  try { writeBreadcrumb(); } catch (_) {}
  const lock = lockArgument();
  if (lock) {
    try { fs.rmSync(lock, { force: true }); } catch (_) {}
  }
}
