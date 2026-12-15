#!/usr/bin/env node
'use strict';

const fs = require('node:fs');

const { applyPermissionAllowlist, permissionAutomationEnabled } = require('../lib/permission-allowlist.js');

function readStdin() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

/**
 * The startup-only allowlist pass. Returns the plain-text lines this hook has always reported (one per
 * line, newline-terminated), or '' when there is nothing to say. SessionStart adds plain stdout to the
 * session context, so session-start.js folds this text into its combined additionalContext.
 */
async function allowlistContext(data = {}, environment = process.env) {
  if (data.source && data.source !== 'startup') return '';
  const projectDir = environment.CLAUDE_PROJECT_DIR || data.cwd || process.cwd();
  if (!permissionAutomationEnabled(projectDir)) return '';
  const result = await applyPermissionAllowlist({ projectPath: projectDir });
  let text = '';
  for (const addition of result.additions) {
    text += `quartermaster auto-allowlist: added ${addition.fingerprint} after ${addition.approvals} approvals\n`;
  }
  for (const blocked of result.blocked) {
    text += `quartermaster auto-allowlist: blocked ${blocked.fingerprint} because it is destructive\n`;
  }
  return text;
}

async function main() {
  const text = await allowlistContext(readStdin());
  if (text) process.stdout.write(text);
}

if (require.main === module) main().catch(() => process.exit(0));

module.exports = { allowlistContext };
