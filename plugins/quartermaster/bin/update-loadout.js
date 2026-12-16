#!/usr/bin/env node
'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { claudeDir, pluginsDir } = require('../lib/paths.js');
const { graphifyUpgradeStep } = require('./graphify.js');

const GATEWAY_MARKETPLACE = 'loadout';
const OBSERVABILITY_PLUGIN = 'observability@loadout';
const LEGACY_GATEWAY_PLUGIN = `codex-gateway@${GATEWAY_MARKETPLACE}`;
const MODEL_GATEWAY_PLUGIN = `model-gateway@${GATEWAY_MARKETPLACE}`;
const UPDATE_SCOPES = new Set(['user', 'project', 'local']);

function parseArgs(argv) {
  const options = { check: false, dryRun: false, claude: 'claude' };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') options.check = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--migrate-model-gateway') options.migrateModelGateway = true;
    else if (arg === '--confirm-sessions-closed') options.confirmSessionsClosed = true;
    else if (arg === '--claude') {
      options.claude = argv[index + 1];
      index += 1;
    } else if (arg === '--wiring-mode') {
      throw new Error('--wiring-mode was removed: model gateway wiring follows the scope where it is recorded. To change it, use /model-gateway:model-gateway env --write-project for one project or env --write-user for machine-wide wiring.');
    } else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }

  if (!options.claude) throw new Error('--claude requires a command');
  return options;
}

function usage() {
  return `Usage: node update-loadout.js [--check] [--dry-run] [--claude <command>]

Refreshes the loadout marketplace, then updates every recorded Loadout
plugin install at user, project, and local scope. Project and local installs run from
their recorded project directory so Claude Code updates the right scope.

  --check       Read installed versions and run model-gateway doctor without updating
  --dry-run     Print every command without running it
  --migrate-model-gateway
                Migrate the retired codex-gateway install after every Claude Code session is closed
  --confirm-sessions-closed
                Required with --migrate-model-gateway because migration moves shared gateway state
  --claude      Claude Code command to run (default: claude)`;
}

function registryPath(env = process.env) {
  return path.join(pluginsDir(env), 'installed_plugins.json');
}

function readRegistry(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function registryInstallEntries(registry) {
  if (!isRecord(registry)) throw new Error('Plugin registry root is not an object');
  if (!isRecord(registry.plugins)) throw new Error('Plugin registry has no plugins object');

  const entries = [];
  for (const [id, installs] of Object.entries(registry.plugins)) {
    if (!Array.isArray(installs)) throw new Error(`Plugin registry entry ${id} is not an install list`);
    installs.forEach((install, index) => {
      if (!isRecord(install)) throw new Error(`Plugin registry entry ${id}[${index}] is not an install object`);
      entries.push({ id, installs, install });
    });
  }
  return entries;
}

function isStaleAgentWorktreeInstall(install) {
  const projectPath = install.projectPath;
  return typeof projectPath === 'string'
    && /[\\/]\.claude[\\/]worktrees[\\/]agent-[^\\/]+[\\/]?$/i.test(projectPath)
    && !fs.existsSync(projectPath);
}

function registryBackupPath(file, date = new Date()) {
  return `${file}.${date.toISOString().replace(/[:.]/g, '-')}.bak`;
}

function reportAgentWorktreeEntries(entries, report, heading) {
  report(`${heading} ${entries.length} stale Sidequest agent worktree plugin registry install(s):`);
  for (const { id, install } of entries) report(`- ${id} (${install.scope ?? 'unknown'}, ${install.projectPath})`);
}

function cleanStaleAgentWorktreeInstalls(registryFile, registry, options, report) {
  const entries = registryInstallEntries(registry);
  const staleEntries = entries.filter(({ install }) => isStaleAgentWorktreeInstall(install));
  if (staleEntries.length === 0) return { entries: [], backupPath: null, cleaned: false };

  if (options.check) {
    reportAgentWorktreeEntries(staleEntries, report, 'Found');
    report('Registry cleanup was not run in check mode. Run /update-loadout to remove these entries.');
    return { entries: staleEntries, backupPath: null, cleaned: false };
  }

  const backupPath = registryBackupPath(registryFile);
  if (options.dryRun) {
    reportAgentWorktreeEntries(staleEntries, report, 'Would remove');
    report(`Registry backup would be written to: ${backupPath}`);
    return { entries: staleEntries, backupPath, cleaned: false };
  }

  fs.copyFileSync(registryFile, backupPath);
  for (const [id, installs] of Object.entries(registry.plugins)) {
    const remaining = installs.filter((install) => !isStaleAgentWorktreeInstall(install));
    if (remaining.length === 0) delete registry.plugins[id];
    else registry.plugins[id] = remaining;
  }
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');

  reportAgentWorktreeEntries(staleEntries, report, 'Removed');
  report(`Registry backup: ${backupPath}`);
  return { entries: staleEntries, backupPath, cleaned: true };
}

function workbenchStatuslinePin(command) {
  return /[\\/]plugins[\\/]cache[\\/]loadout[\\/]workbench[\\/][^\\/]+[\\/]bin[\\/]workbench-statusline\.js/i.test(String(command || ''));
}

function readSettings(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`Could not read ${filePath}: ${error.message}`);
  }
}

function writeSettings(filePath, settings) {
  fs.writeFileSync(filePath, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function healStatusline(settings, fallbackStatusLine, command) {
  if (!workbenchStatuslinePin(settings?.statusLine?.command)) return { settings, healed: false, removed: false };
  const next = structuredClone(settings);
  if (fallbackStatusLine?.command && !workbenchStatuslinePin(fallbackStatusLine.command)) {
    delete next.statusLine;
    return { settings: next, healed: true, removed: true };
  }
  next.statusLine = { ...next.statusLine, type: 'command', command };
  return { settings: next, healed: true, removed: false };
}

function healStatuslineFile(filePath, fallbackStatusLine, command, dryRun) {
  const settings = readSettings(filePath);
  if (!settings) return { filePath, healed: false, removed: false };
  const result = healStatusline(settings, fallbackStatusLine, command);
  if (result.healed && !dryRun) writeSettings(filePath, result.settings);
  return { filePath, ...result };
}

// The statusline belongs to the observability plugin. Resolve its setup module from
// the install registry rather than importing it, so Observability keeps working for the
// people who never installed it directly.
function observabilitySetup(env) {
  const registryFile = path.join(pluginsDir(env), 'installed_plugins.json');
  let registry;
  try { registry = JSON.parse(fs.readFileSync(registryFile, 'utf8')); } catch { return null; }
  const installs = registry?.plugins?.[OBSERVABILITY_PLUGIN];
  if (!Array.isArray(installs)) return null;
  for (const install of installs) {
    if (!install?.installPath) continue;
    const script = path.join(install.installPath, 'bin', 'setup-observability.js');
    if (fs.existsSync(script)) {
      try { return require(script); } catch { return null; }
    }
  }
  return null;
}

function healStaleStatuslines(instances, options = {}) {
  const env = options.env || process.env;
  const setup = options.observabilitySetup || observabilitySetup(env);
  if (!setup) return [];
  const { ensureStatuslineShim, statuslineCommand } = setup;
  const shimHome = options.shimHome;
  const command = statuslineCommand(shimHome);
  const userSettingsPath = path.join(claudeDir(env), 'settings.json');
  const user = healStatuslineFile(userSettingsPath, null, command, options.dryRun);
  const userStatusLine = user.settings?.statusLine;
  const projects = [...new Set(instances.map((instance) => instance.projectPath).filter(Boolean))];
  const results = [user];
  for (const projectPath of projects) {
    const claudeDir = path.join(projectPath, '.claude');
    const legacy = healStatuslineFile(path.join(claudeDir, 'settings.json'), userStatusLine, command, options.dryRun);
    const local = healStatuslineFile(path.join(claudeDir, 'settings.local.json'), legacy.settings?.statusLine || userStatusLine, command, options.dryRun);
    results.push(legacy, local);
  }
  if (results.some((result) => result.healed) && !options.dryRun) ensureStatuslineShim(shimHome);
  return results.filter((result) => result.healed);
}

function pluginIdParts(id) {
  const index = String(id).lastIndexOf('@');
  return index > 0 ? { name: id.slice(0, index), marketplace: id.slice(index + 1) } : null;
}

function installedPlugins(registry) {
  const instances = [];

  for (const [id, installs] of Object.entries(registry?.plugins ?? {})) {
    if (!Array.isArray(installs)) continue;
    for (const install of installs) {
      if (!UPDATE_SCOPES.has(install?.scope) || !pluginIdParts(id)) continue;
      instances.push({ id, ...install });
    }
  }

  return instances.sort((left, right) => {
    const leftParts = pluginIdParts(left.id);
    const rightParts = pluginIdParts(right.id);
    const leftProject = left.projectPath ?? '';
    const rightProject = right.projectPath ?? '';
    return leftParts.marketplace.localeCompare(rightParts.marketplace)
      || left.id.localeCompare(right.id)
      || left.scope.localeCompare(right.scope)
      || leftProject.localeCompare(rightProject);
  });
}

function loadoutPlugins(registry) {
  return installedPlugins(registry).filter((instance) => pluginIdParts(instance.id)?.marketplace === GATEWAY_MARKETPLACE);
}

function legacyGatewayInstances(instances) {
  return instances.filter((instance) => instance.id === LEGACY_GATEWAY_PLUGIN);
}

function modelGatewayInstances(instances) {
  return instances.filter((instance) => instance.id === MODEL_GATEWAY_PLUGIN);
}

function matchingInstall(instance, candidates) {
  return candidates.some((candidate) => candidate.scope === instance.scope && candidate.projectPath === instance.projectPath);
}

function gatewayMigrationInstruction() {
  return `Migration required: codex-gateway was renamed to model-gateway. Close every Claude Code session using Codex, then run from a terminal:\n  node "${__filename}" --migrate-model-gateway --confirm-sessions-closed\nThis installs model-gateway at the legacy scopes, moves only ~/.claude/codex-gateway state, starts and verifies the new gateway, then retires the legacy registry entries. The normal updater will not run stale codex-gateway setup or wiring.`;
}

function moveLegacyGatewayState(home, options) {
  const legacyState = path.join(home, '.claude', 'codex-gateway');
  const modelState = path.join(home, '.claude', 'model-gateway');
  if (!fs.existsSync(legacyState)) return { moved: false, legacyState, modelState };
  if (fs.existsSync(modelState)) {
    throw new Error(`Refusing to merge legacy gateway state into existing ${modelState}. Move it aside after checking it, then retry the migration.`);
  }
  if (!options.dryRun) fs.renameSync(legacyState, modelState);
  return { moved: true, legacyState, modelState };
}

function isStaleProjectInstance(instance) {
  return instance.scope !== 'user' && Boolean(instance.projectPath) && !fs.existsSync(instance.projectPath);
}

function staleProjectInstances(instances) {
  return instances.filter(isStaleProjectInstance);
}

function activeProjectInstances(instances) {
  return instances.filter((instance) => !isStaleProjectInstance(instance));
}

function reportStaleProjectInstances(instances, report) {
  if (instances.length === 0) return;
  report(`Skipped ${instances.length} stale project install(s): directory no longer exists:`);
  for (const instance of instances) report(`- ${instance.id} (${instance.scope}, ${instance.projectPath})`);
  report('The plugin registry was left unchanged. Remove stale entries from /plugin if you no longer need them.');
}

function installKey(instance) {
  return [instance.id, instance.scope, instance.projectPath ?? ''].join('\u0000');
}

function versionTransitions(before, after) {
  const prior = new Map(before.map((instance) => [installKey(instance), instance.version ?? 'unknown']));
  return after.flatMap((instance) => {
    const from = prior.get(installKey(instance));
    const to = instance.version ?? 'unknown';
    return from && from !== to ? [{ instance, from, to }] : [];
  });
}

function reportVersionTransitions(transitions, report) {
  if (transitions.length === 0) {
    report('Loadout version transitions: none recorded.');
    return;
  }
  report('Loadout version transitions:');
  for (const { instance, from, to } of transitions) {
    report(`- ${instance.id} ${from} -> ${to} (${instance.scope}${instance.projectPath ? `, ${instance.projectPath}` : ''})`);
  }
  report('Release notes are not stored in Claude Code\'s installed-plugin registry, so this updater cannot reliably list commit subjects for these transitions. Add release notes to the marketplace metadata to make that available here.');
}

function marketplacesFor(registryOrInstances) {
  const ids = Array.isArray(registryOrInstances)
    ? registryOrInstances.map((instance) => instance.id)
    : Object.keys(registryOrInstances?.plugins ?? {});
  return [...new Set(ids.map((id) => pluginIdParts(id)?.marketplace).filter(Boolean))].sort();
}

// `claude plugin` is a short-lived Claude Code process, but it still runs user
// SessionEnd hooks. The CLI honors this environment variable and permits up to
// an hour; one minute avoids cancellation noise under load without replacing
// the caller's account-scoped environment.
const SESSIONEND_HOOKS_TIMEOUT_MS = '60000';

function pluginCommandEnv(env) {
  return { ...env, CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: SESSIONEND_HOOKS_TIMEOUT_MS };
}

function updateCommand(instance, claude, env = process.env) {
  return {
    command: claude,
    args: ['plugin', 'update', instance.id, '--scope', instance.scope],
    cwd: instance.scope === 'user' ? undefined : instance.projectPath,
    env: pluginCommandEnv(env),
    label: `${instance.id} (${instance.scope}${instance.projectPath ? `, ${instance.projectPath}` : ''})`,
  };
}

function installModelGatewayCommand(instance, claude) {
  return {
    command: claude,
    args: ['plugin', 'install', MODEL_GATEWAY_PLUGIN, '--scope', instance.scope],
    cwd: instance.scope === 'user' ? undefined : instance.projectPath,
    label: `${MODEL_GATEWAY_PLUGIN} (${instance.scope}${instance.projectPath ? `, ${instance.projectPath}` : ''})`,
  };
}

function retireLegacyGatewayCommand(instance, claude) {
  return {
    command: claude,
    args: ['plugin', 'uninstall', LEGACY_GATEWAY_PLUGIN, '--scope', instance.scope],
    cwd: instance.scope === 'user' ? undefined : instance.projectPath,
    label: `retire ${LEGACY_GATEWAY_PLUGIN} (${instance.scope}${instance.projectPath ? `, ${instance.projectPath}` : ''})`,
  };
}

function marketplaceCommand(marketplace, claude, env = process.env) {
  return {
    command: claude,
    args: ['plugin', 'marketplace', 'update', marketplace],
    env: pluginCommandEnv(env),
    label: `${marketplace} marketplace`,
  };
}

// Mirrors lib/paths.js's claudeDir(env), but falls back to the given `home`
// instead of always os.homedir() so callers (and tests) can sandbox the
// fallback location without needing CLAUDE_CONFIG_DIR set.
function gatewayConfigDir(env, home) {
  return env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
}

// The launcher is written under the active account's config dir (see
// registry-writer.js's writeUpdateLauncher), not always literal `~/.claude` —
// CLAUDE_CONFIG_DIR redirects a non-default account away from the shared
// default tree, so every account gets its own launcher instead of clobbering
// one shared file. Falls back to the pre-fix shared path only when the
// account-scoped launcher has not been (re)written yet, so an install that
// hasn't rerun setup since this fix lands still finds something to run.
function gatewayUpdateCommand(home = os.homedir(), env = process.env) {
  const configuredPath = path.join(gatewayConfigDir(env, home), 'model-gateway', 'update.js');
  const legacyPath = path.join(home, '.claude', 'model-gateway', 'update.js');
  const launcher = fs.existsSync(configuredPath) || !fs.existsSync(legacyPath) ? configuredPath : legacyPath;
  return {
    command: process.execPath,
    args: [launcher],
    label: 'model-gateway update',
  };
}

// SQ-343. Where Claude Code turned model-gateway off for this tree, or null when
// it is on. Claude Code resolves enabledPlugins with the same precedence as env
// (project-local, project-shared, then the active config dir's user settings),
// so the first file naming the plugin with a boolean decides. Only an explicit
// `false` disables: a tree that never mentions the plugin keeps the old
// behaviour. Mirrors gatewayPluginEnablement() in model-gateway's
// settings-wiring.js, which gates `setup` itself for an older updater.
function gatewayPluginDisabled({ env = process.env, home = os.homedir(), cwd = process.cwd() } = {}) {
  const sources = [
    ['project-local', path.join(cwd, '.claude', 'settings.local.json')],
    ['project-shared', path.join(cwd, '.claude', 'settings.json')],
    ['user', path.join(gatewayConfigDir(env, home), 'settings.json')],
  ];
  for (const [source, file] of sources) {
    let value;
    try { value = JSON.parse(fs.readFileSync(file, 'utf8'))?.enabledPlugins?.[MODEL_GATEWAY_PLUGIN]; } catch { continue; }
    if (typeof value === 'boolean') return value ? null : { source, file };
  }
  return null;
}

function installGatewayUpdateLauncher(instances, home = os.homedir()) {
  const gateways = activeProjectInstances(instances)
    .filter((instance) => instance.id === MODEL_GATEWAY_PLUGIN && instance.installPath)
    .sort((left, right) => String(right.version || '').localeCompare(String(left.version || ''))
      || String(right.lastUpdated || '').localeCompare(String(left.lastUpdated || '')));
  const writer = gateways.length > 0 && path.join(gateways[0].installPath, 'hooks', 'registry-writer.js');
  if (!writer || !fs.existsSync(writer)) return { written: true, skipped: true };
  const { writeUpdateLauncher } = require(writer);
  return writeUpdateLauncher({ home });
}

function gatewayCommand(instances, action) {
  const gateways = activeProjectInstances(instances).filter((instance) => instance.id === MODEL_GATEWAY_PLUGIN && instance.installPath);
  if (gateways.length === 0) return null;

  const newest = gateways.sort((left, right) => String(right.lastUpdated ?? '').localeCompare(String(left.lastUpdated ?? '')))[0];
  return {
    command: process.execPath,
    args: [path.join(newest.installPath, 'bin', 'model-gateway.js'), action],
    cwd: newest.scope === 'user' ? undefined : newest.projectPath,
    label: `model-gateway ${action}`,
  };
}

function gatewayWiringMode(home = os.homedir()) {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, '.claude', 'model-gateway', 'wiring.json'), 'utf8')).mode === 'global'
      ? 'global'
      : 'local';
  } catch { return 'local'; }
}

function gatewayWiringCommand(instances, projectPath) {
  const gateway = gatewayCommand(instances, 'env');
  if (!gateway) return null;
  return {
    ...gateway,
    args: [...gateway.args, '--write-user', '--reconcile'],
    cwd: projectPath,
    label: `model-gateway wire global${projectPath ? ` (reconciling ${projectPath})` : ''}`,
  };
}

function recordedProjects(instances) {
  return [...new Set(activeProjectInstances(instances).map((instance) => instance.projectPath).filter(Boolean))];
}

function healGatewayWiring(instances, options, run, report) {
  const mode = 'global';
  const projects = recordedProjects(instances);
  const results = [];
  const failures = [];

  // Recorded projects first, so any stale per-project block is recorded and then
  // cleared; the final pass covers the case where there are no projects at all.
  for (const projectPath of [...projects, undefined]) {
    const command = gatewayWiringCommand(instances, projectPath);
    if (!command) break;
    results.push(command);
    if (!execute(command, options, run, report)) failures.push(command.label);
  }

  if (failures.length > 0) {
    report('Gateway wiring did not finish. Per-project ANTHROPIC_BASE_URL blocks may still shadow the global setting; run model-gateway remote-control doctor to see which file wins.');
    return { mode, results, failures };
  }
  report('Global gateway wiring applies to new Claude Code sessions. Restart open sessions.');
  if (projects.length > 0) report(`Reconciled model-gateway-owned wiring across ${projects.length} recorded project(s).`);
  return { mode, results, failures };
}

function commandText(command) {
  return [command.command, ...command.args].map((part) => JSON.stringify(part)).join(' ');
}

// SQ-345. A tree that disabled model-gateway still has projects wired to it, and
// those are the sessions that fail with ECONNREFUSED once the gateway is down.
// The installed gateway owns its per-account port and its wiring registry, so
// ask its read-only `wired-projects` report (the same list doctor prints) rather
// than re-deriving either here. It runs from this updater's cwd so it reads the
// same enabledPlugins this updater found disabled, and it starts nothing.
function reportStaleGatewayWiring({ instances, env, cwd, options, run, report }) {
  const command = gatewayCommand(instances, 'wired-projects');
  if (!command) return;
  const listing = { ...command, cwd, env, label: 'model-gateway wired-projects' };
  if (options.dryRun) {
    report(`Would list projects still wired to the disabled gateway: ${commandText(listing)}`);
    return;
  }
  const result = run(listing);
  if (result.ok) {
    if (result.output) report(result.output);
    return;
  }
  report(`Could not list projects still wired to the disabled gateway (${result.error || 'the installed model-gateway may predate wired-projects'}). Run ${commandText({ ...command, args: [...command.args.slice(0, -1), 'doctor'] })} to see them.`);
}

function defaultRun(command) {
  const result = childProcess.spawnSync(command.command, command.args, {
    cwd: command.cwd,
    env: command.env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });

  return {
    ok: result.status === 0 && !result.error,
    output: [result.stdout, result.stderr].filter(Boolean).join('').trim(),
    error: result.error?.message,
  };
}

function reloadAdvice(instances) {
  const projects = [...new Set(instances.map((instance) => instance.projectPath).filter(Boolean))];
  const lines = ['Reload required: every Claude Code session that had a plugin loaded before this run. Use /reload-plugins, or restart if reload does not pick up the new version.'];
  if (instances.some((instance) => instance.scope === 'user')) lines.push('User scope: reload every open Claude Code session.');
  for (const project of projects) lines.push(`Project/local scope: reload sessions open in ${project}.`);
  return lines;
}

function execute(command, options, run, report) {
  report(`\n${command.label}\n  ${commandText(command)}${command.cwd ? `\n  cwd: ${command.cwd}` : ''}`);
  if (options.dryRun) return true;

  const result = run(command);
  if (result.output) report(result.output);
  if (result.ok) return true;
  report(`FAILED: ${result.error ?? 'command exited unsuccessfully'}`);
  return false;
}

function runModelGatewayMigration({ env = process.env, registryFile = registryPath(env), home = os.homedir(), options, run = defaultRun, report = console.log }) {
  if (!options.confirmSessionsClosed) {
    report('Migration stopped: close every Claude Code session using Codex, then retry with --confirm-sessions-closed. The migration will not stop the shared gateway for you.');
    return { ok: false, failures: ['model-gateway migration confirmation required'] };
  }

  const registry = readRegistry(registryFile);
  registryInstallEntries(registry);
  const legacy = activeProjectInstances(legacyGatewayInstances(loadoutPlugins(registry)));
  if (legacy.length === 0) {
    report('model-gateway migration is not needed: no active codex-gateway install remains.');
    return { ok: true, failures: [] };
  }

  const failures = [];
  for (const instance of legacy) {
    const command = installModelGatewayCommand(instance, options.claude);
    if (!execute(command, options, run, report)) failures.push(command.label);
  }
  if (failures.length > 0) {
    report(`Migration stopped before changing gateway state because ${failures.length} model-gateway install(s) failed.`);
    return { ok: false, failures };
  }
  if (options.dryRun) {
    report(`Would move gateway-owned state from ${path.join(home, '.claude', 'codex-gateway')} to ${path.join(home, '.claude', 'model-gateway')}, then run model-gateway setup, ensure, doctor, and retire codex-gateway.`);
    return { ok: true, failures: [] };
  }

  const updated = loadoutPlugins(readRegistry(registryFile));
  const gateways = modelGatewayInstances(updated);
  const missing = legacy.filter((instance) => !matchingInstall(instance, gateways));
  if (missing.length > 0) {
    report('Migration stopped before changing gateway state because Claude Code did not record every new model-gateway install.');
    return { ok: false, failures: ['model-gateway install missing from registry'] };
  }

  try {
    const state = moveLegacyGatewayState(home, options);
    if (state.moved) report(`Moved gateway-owned state to ${state.modelState}.`);
  } catch (error) {
    report(`Migration stopped: ${error.message}`);
    return { ok: false, failures: ['gateway state move failed'] };
  }

  for (const action of ['setup', 'ensure', 'doctor']) {
    const command = gatewayCommand(gateways, action);
    if (!command || !execute(command, options, run, report)) failures.push(`model-gateway ${action}`);
  }
  if (failures.length === 0) {
    const wiring = healGatewayWiring(updated, { ...options, home }, run, report);
    failures.push(...wiring.failures);
  }
  if (failures.length > 0) {
    report('Migration kept the legacy registry entries because the new gateway did not finish setup, verification, and wiring.');
    return { ok: false, failures };
  }

  for (const instance of legacy) {
    const command = retireLegacyGatewayCommand(instance, options.claude);
    if (!execute(command, options, run, report)) failures.push(command.label);
  }
  if (failures.length > 0) {
    report('Migration verified model-gateway, but one or more legacy registry entries could not be retired. Retry the migration after resolving those failures.');
    return { ok: false, failures };
  }

  report('model-gateway migration completed. Start a new Claude Code session, then use /reload-plugins if the model picker is still stale.');
  return { ok: true, failures: [] };
}

function runUpdate({ env = process.env, registryFile = registryPath(env), home = os.homedir(), cwd = process.cwd(), options, run = defaultRun, report = console.log, installGatewayLauncher = installGatewayUpdateLauncher }) {
  let registry;
  try {
    registry = readRegistry(registryFile);
    registryInstallEntries(registry);
  } catch (error) {
    report(`Registry GC skipped: ${error.message}. Registry was left unchanged.`);
    throw error;
  }
  const legacyGateways = legacyGatewayInstances(loadoutPlugins(registry));
  if (legacyGateways.length > 0) {
    report(gatewayMigrationInstruction());
    return {
      ok: false,
      instances: loadoutPlugins(registry),
      staleInstances: [],
      registryGc: { entries: [], backupPath: null, cleaned: false },
      failures: ['model-gateway migration required'],
      migrationRequired: true,
    };
  }
  const registryGc = cleanStaleAgentWorktreeInstalls(registryFile, registry, options, report);
  let instances = loadoutPlugins(registry);
  const staleInstances = staleProjectInstances(instances).filter((instance) => !isStaleAgentWorktreeInstall(instance));
  instances = activeProjectInstances(instances);
  const beforeUpdate = instances;

  reportStaleProjectInstances(staleInstances, report);
  if (instances.length === 0) {
    report(`No active user, project, or local Loadout plugin installs found in ${registryFile}.`);
    return { ok: true, instances, staleInstances, registryGc, failures: [] };
  }

  const marketplaces = marketplacesFor(instances);
  report(`Found ${instances.length} Loadout plugin install(s) from ${marketplaces.length} marketplace(s):`);
  for (const instance of instances) report(`- ${instance.id} ${instance.version ?? 'unknown'} (${instance.scope}${instance.projectPath ? `, ${instance.projectPath}` : ''})`);
  report('Other marketplaces are managed by Claude Code auto-update — not touched.');

  const failures = [];
  if (!options.check) {
    for (const marketplace of marketplaces) {
      const command = marketplaceCommand(marketplace, options.claude, env);
      if (!execute(command, options, run, report)) failures.push(command.label);
    }

    for (const instance of instances) {
      const command = updateCommand(instance, options.claude, env);
      if (!execute(command, options, run, report)) failures.push(command.label);
    }

    if (!options.dryRun) {
      instances = activeProjectInstances(loadoutPlugins(readRegistry(registryFile)));
      reportVersionTransitions(versionTransitions(beforeUpdate, instances), report);
    } else {
      report('Dry run cannot know version targets until Claude Code refreshes the marketplace. It will print the gateway restart warning before it would run setup.');
    }
  } else {
    report('\nCheck mode does not refresh marketplaces or update plugins. Claude Code normally checks plugin updates after session start with up to a 10-minute delay when marketplace auto-update is enabled.');
    report('Check mode reports installed versions only. It cannot determine available version transitions or release notes without refreshing the marketplace.');
  }

  const gateways = modelGatewayInstances(instances);
  // SQ-343: the stable updater runs `model-gateway setup`, which starts the
  // daemon. A tree that disabled the plugin still gets its files updated above,
  // but must not get a running gateway. --check's doctor is read-only, so it stays.
  const gatewayDisabled = gateways.length > 0 && !options.check ? gatewayPluginDisabled({ env, home, cwd }) : null;
  if (gatewayDisabled) {
    report(`\nGateway update skipped: ${MODEL_GATEWAY_PLUGIN} is disabled in ${gatewayDisabled.file}, so the updater did not run model-gateway setup and did not start the gateway. Its plugin files were still updated. Enable the plugin and rerun to start it.`);
    reportStaleGatewayWiring({ instances, env, cwd, options, run, report });
  }
  const gateway = gateways.length > 0 && !gatewayDisabled ? (options.check ? gatewayCommand(instances, 'doctor') : gatewayUpdateCommand(home, env)) : null;
  let gatewaySetupOk = true;
  if (gateway && !options.check && !options.dryRun) {
    const launcher = installGatewayLauncher(instances, home);
    if (!launcher.written) {
      gatewaySetupOk = false;
      failures.push(gateway.label);
      report(`FAILED: could not install the stable model-gateway updater (${launcher.reason || 'unknown reason'})`);
    }
  }
  if (gateway && !options.check) {
    report('Gateway update: the stable updater runs model-gateway setup, which restarts the gateway with the running listener kept available, retires a leftover claude-code-proxy that this tree\'s old gateway started (leaving ~/.config/claude-code-proxy alone), and reports the resulting state.');
  }
  if (gateway && gatewaySetupOk) {
    gatewaySetupOk = execute(gateway, options, run, report);
    if (!gatewaySetupOk) failures.push(gateway.label);
  }

  let healedGatewayWiring = { mode: 'preserved-recorded-scope', results: [], failures: [] };
  if (!options.check && gateway && gatewaySetupOk) {
    report('Gateway wiring is handled by the stable model-gateway updater.');
  }

  // graphify is the opt-in structural layer codebase-mapper can use. Upgrade it only when
  // it is already installed: setup owns the decision to install it, and an updater that
  // silently installed a Python tool nobody asked for would not be opt-in. A failure here
  // is reported and carried, like every other step.
  const graphify = graphifyUpgradeStep({ options, run, report, execute });
  failures.push(...graphify.failures);

  const healedStatuslines = options.check ? [] : healStaleStatuslines(instances, { env, dryRun: options.dryRun });
  if (healedStatuslines.length > 0) {
    report(`Healed ${healedStatuslines.length} stale managed status-line shim setting(s).`);
  }

  for (const line of reloadAdvice(instances)) report(line);
  if (failures.length > 0) report(`\nCompleted with ${failures.length} failure(s): ${failures.join(', ')}`);
  else report('\nCompleted successfully.');
  return { ok: failures.length === 0, instances, staleInstances, registryGc, failures, graphify, healedGatewayWiring, healedStatuslines };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(usage());
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    console.log(usage());
    return;
  }

  try {
    const result = options.migrateModelGateway
      ? runModelGatewayMigration({ options })
      : runUpdate({ options });
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`Loadout update failed: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  GATEWAY_MARKETPLACE,
  LEGACY_GATEWAY_PLUGIN,
  MODEL_GATEWAY_PLUGIN,
  commandText,
  // Exported so bin/graphify.js's upgrade step runs the same reporting and failure
  // handling as every other updater step instead of a second copy of it.
  execute,
  gatewayCommand,
  gatewayPluginDisabled,
  gatewayUpdateCommand,
  installGatewayUpdateLauncher,
  gatewayMigrationInstruction,
  gatewayWiringCommand,
  healGatewayWiring,
  healStaleStatuslines,
  healStatusline,
  installedPlugins,
  marketplaceCommand,
  marketplacesFor,
  parseArgs,
  registryPath,
  runModelGatewayMigration,
  runUpdate,
  loadoutPlugins,
  updateCommand,
  workbenchStatuslinePin,
};
