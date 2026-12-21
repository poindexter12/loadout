'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeFileAtomically } = require('./atomic-file.js');
const { CLAUDE_CONFIG_DIR, COMPAT_BASE_URL, CUSTOM_HEADERS_ENV, DEFAULT_BASE_URL, GATEWAY_MODELS_CACHE, LEGACY_DEFAULT_BASE_URL, LEGACY_ENV_BLOCK, MODEL_PROFILE_HEADER, PIN_ALIASES, PROJECT_WIRING_REGISTRY_PATH, STATIC_ENV_BLOCK, STATE, WIRING_CONFIG_PATH } = require('./runtime.js');
const { isGatewayModelId, ourBaseUrls } = require('./pins.js');

// Project-local wiring is the default so each repository opts into the
// machine-local gateway endpoint independently. Claude Code still lets a local
// setting shadow user settings, so doctor reports the effective source and
// treats conflicting gateway modes as an error.
const WIRING_SCOPE = 'project';

function selectedWiringScope() {
  return WIRING_SCOPE;
}

// A leftover {"mode":"local"} from an older install must not silently keep a
// project wired against the user scope, so retiring the file is part of migrating.
function retireWiringModeConfig() {
  try {
    fs.rmSync(WIRING_CONFIG_PATH);
    return true;
  } catch { return false; }
}

function settingsPath(scope) {
  if (scope === 'project') return path.join(process.cwd(), '.claude', 'settings.local.json');
  if (scope === 'legacy-project' || scope === 'project-shared') return path.join(process.cwd(), '.claude', 'settings.json');
  // User settings live in the ACTIVE config dir: with CLAUDE_CONFIG_DIR set,
  // ~/.claude may be a different account's tree entirely, and writing there
  // wires (and pollutes) the wrong account.
  return path.join(CLAUDE_CONFIG_DIR, 'settings.json');
}

// Claude Code reads settings in this order, so a definition earlier in the list
// shadows every later one.
const SETTINGS_SOURCES = ['project-local', 'project-shared', 'user'];

function scopeForSource(source) {
  return source === 'project-local' ? 'project' : source;
}

function settingsBaseUrl(source) {
  const file = settingsPath(scopeForSource(source));
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')).env?.ANTHROPIC_BASE_URL;
    return typeof value === 'string' ? { source, file, value } : null;
  } catch { return null; }
}

function effectiveBaseUrl() {
  const definitions = [];
  if (typeof process.env.ANTHROPIC_BASE_URL === 'string') {
    definitions.push({ source: 'env', file: null, value: process.env.ANTHROPIC_BASE_URL });
  }
  for (const source of SETTINGS_SOURCES) {
    const definition = settingsBaseUrl(source);
    if (definition) definitions.push(definition);
  }
  const [winner, ...shadowed] = definitions;
  return winner ? { ...winner, shadowed } : { value: null, source: null, file: null, shadowed: [] };
}

// SQ-307. Anthropic's own endpoint is what Claude Code uses with no setting at
// all, and every URL in ourBaseUrls() is one this plugin wrote, so both are ours
// to replace. Anything else is an endpoint the user pointed Claude Code at
// deliberately: another local gateway, a relay, a corporate proxy. setup read
// such a project as merely "not wired" and overwrote the value with no notice,
// which both broke that project and destroyed the only record of the choice.
function isForeignBaseUrl(value) {
  if (typeof value !== 'string') return false;
  const url = value.trim();
  if (!url || ourBaseUrls().includes(url)) return false;
  let hostname;
  // An unparsable value is still not ours, and guessing at it is how a typo
  // becomes a silent overwrite.
  try { hostname = new URL(url).hostname.toLowerCase(); } catch { return true; }
  return hostname !== 'anthropic.com' && !hostname.endsWith('.anthropic.com');
}

// The files a write to `scope` would become the effective ANTHROPIC_BASE_URL
// for: its own target plus every lower-precedence file it would newly shadow. A
// user-scope write shadows nothing, so it only answers for its own file.
const WRITE_PRECEDENCE_SOURCES = {
  project: SETTINGS_SOURCES,
  user: ['user'],
};

// The foreign base URL a write to `scope` would replace or shadow, or null when
// there is none. Only the highest-precedence definition can be answered for:
// once a gateway URL already wins, a foreign value underneath it is already
// shadowed and the write changes nothing about it.
function foreignBaseUrlForWrite(scope) {
  for (const source of WRITE_PRECEDENCE_SOURCES[scope] || SETTINGS_SOURCES) {
    const definition = settingsBaseUrl(source);
    if (!definition) continue;
    return isForeignBaseUrl(definition.value) ? definition : null;
  }
  return null;
}

function readSettingsForWrite(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw new Error(`Could not read ${file}: ${error.message}`);
  }
}

function writeSettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

// SQ-537. ANTHROPIC_CUSTOM_HEADERS is only PARTLY ours: this plugin owns one
// LINE of it (`x-model-gateway-profile: <name>`) and never the key, which the
// user sets for their own headers too. Every caller of ownedGatewayEnvEntries
// deletes whole keys, so the key is excluded there by name -- a future
// STATIC_ENV_BLOCK entry cannot quietly claim it -- and removal of our line
// goes through stripGatewayProfileHeader instead.
const PARTIALLY_OWNED_ENV_KEYS = Object.freeze([CUSTOM_HEADERS_ENV]);

// The env entries this plugin owns OUTRIGHT, which unwiring may delete whole.
function ownedGatewayEnvEntries(env) {
  return Object.entries(env || {}).filter(([key, value]) => (
    !PARTIALLY_OWNED_ENV_KEYS.includes(key)
    && (
      (key === 'ANTHROPIC_BASE_URL' && ourBaseUrls().includes(value))
      || Object.values(PIN_ALIASES).includes(key)
      || (Object.hasOwn(STATIC_ENV_BLOCK, key) && String(value) === String(STATIC_ENV_BLOCK[key]))
    )
  ));
}

// ANTHROPIC_CUSTOM_HEADERS is newline-separated `Name: value` lines. Claude
// Code sends every line it holds, so a line of the user's own must survive
// everything this plugin does to the key.
function customHeaderLines(value) {
  return typeof value === 'string' ? value.split(/\r?\n/) : [];
}

function isGatewayProfileHeaderLine(line) {
  const colon = line.indexOf(':');
  return colon > 0 && line.slice(0, colon).trim().toLowerCase() === MODEL_PROFILE_HEADER;
}

// The value ANTHROPIC_CUSTOM_HEADERS should hold once our line names `profile`
// (or is gone, when profile is null): every other line kept, in order, ours
// replaced in place or appended. null means the key holds nothing of anyone's
// and should be deleted rather than left as an empty string.
function customHeadersWithProfile(value, profile = null) {
  const kept = customHeaderLines(value).filter((line) => line.trim() && !isGatewayProfileHeaderLine(line));
  const lines = profile ? [...kept, `${MODEL_PROFILE_HEADER}: ${profile}`] : kept;
  return lines.length ? lines.join('\n') : null;
}

// The profile a settings env block selects, or null. doctor reads this to say
// which projects select which profile, and whether the name still exists.
function gatewayProfileHeader(env) {
  const line = customHeaderLines(env?.[CUSTOM_HEADERS_ENV]).find(isGatewayProfileHeaderLine);
  if (!line) return null;
  const value = line.slice(line.indexOf(':') + 1).trim();
  return value || null;
}

// Removes only our line from an env block, in place. The key is deleted when
// nothing of the user's is left in it, and left entirely alone when it holds
// no line of ours. Returns whether anything changed.
function stripGatewayProfileHeader(env) {
  if (!env || !Object.hasOwn(env, CUSTOM_HEADERS_ENV)) return false;
  const current = env[CUSTOM_HEADERS_ENV];
  if (!customHeaderLines(current).some(isGatewayProfileHeaderLine)) return false;
  const next = customHeadersWithProfile(current, null);
  if (next === null) delete env[CUSTOM_HEADERS_ENV];
  else env[CUSTOM_HEADERS_ENV] = next;
  return true;
}

// Writes our line into an env block, in place, keeping every other line.
function setGatewayProfileHeader(env, profile) {
  const next = customHeadersWithProfile(env[CUSTOM_HEADERS_ENV], profile);
  if (next === null) delete env[CUSTOM_HEADERS_ENV];
  else env[CUSTOM_HEADERS_ENV] = next;
}

function projectSettingsFile(projectDirectory) {
  return path.join(projectDirectory, '.claude', 'settings.local.json');
}

function canonicalPath(value) {
  const resolved = path.resolve(value);
  const missingSegments = [];
  let existingAncestor = resolved;
  while (!fs.existsSync(existingAncestor)) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) break;
    missingSegments.unshift(path.basename(existingAncestor));
    existingAncestor = parent;
  }
  try {
    const canonical = fs.realpathSync.native(existingAncestor);
    const completed = path.join(canonical, ...missingSegments);
    return process.platform === 'win32' ? completed.toLowerCase() : completed;
  } catch {
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
}

function registryKey(projectDirectory) {
  return canonicalPath(projectDirectory);
}

function writeProjectWiringRegistry(projects) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(PROJECT_WIRING_REGISTRY_PATH, JSON.stringify({ projects }, null, 2) + '\n', { mode: 0o600 });
}

function registeredProjectWirings() {
  let recorded = [];
  let registryExists = false;
  let registryNeedsRewrite = false;
  try {
    registryExists = true;
    const parsed = JSON.parse(fs.readFileSync(PROJECT_WIRING_REGISTRY_PATH, 'utf8'));
    if (Array.isArray(parsed.projects)) recorded = parsed.projects;
    else registryNeedsRewrite = true;
  } catch (error) {
    if (error?.code === 'ENOENT') registryExists = false;
    else registryNeedsRewrite = true;
  }

  const seen = new Set();
  const valid = [];
  for (const entry of recorded) {
    if (typeof entry !== 'string' || !path.isAbsolute(entry)) continue;
    const project = path.normalize(entry);
    const key = registryKey(project);
    if (seen.has(key)) continue;
    let baseUrl;
    try {
      if (!fs.statSync(project).isDirectory()) continue;
      baseUrl = JSON.parse(fs.readFileSync(projectSettingsFile(project), 'utf8')).env?.ANTHROPIC_BASE_URL;
    } catch { continue; }
    if (!ourBaseUrls().includes(baseUrl)) continue;
    seen.add(key);
    valid.push({ project, file: projectSettingsFile(project), value: baseUrl });
  }

  const projects = valid.map(({ project }) => project);
  if (registryExists && (registryNeedsRewrite || JSON.stringify(projects) !== JSON.stringify(recorded))) writeProjectWiringRegistry(projects);
  return valid;
}

function recordProjectWiring(projectDirectory = process.cwd()) {
  const project = path.resolve(projectDirectory);
  let baseUrl;
  try {
    baseUrl = JSON.parse(fs.readFileSync(projectSettingsFile(project), 'utf8')).env?.ANTHROPIC_BASE_URL;
  } catch { return registeredProjectWirings(); }
  if (!ourBaseUrls().includes(baseUrl)) return registeredProjectWirings();

  const wirings = registeredProjectWirings();
  if (!wirings.some((entry) => registryKey(entry.project) === registryKey(project))) {
    wirings.push({ project, file: projectSettingsFile(project), value: baseUrl });
    writeProjectWiringRegistry(wirings.map((entry) => entry.project));
  }
  return wirings;
}

function removeOwnedProjectWiring(file, targetBaseUrl) {
  const settings = readSettingsForWrite(file);
  if (!ourBaseUrls().includes(settings.env?.ANTHROPIC_BASE_URL) || settings.env.ANTHROPIC_BASE_URL === targetBaseUrl) return false;
  const entries = ownedGatewayEnvEntries(settings.env);
  if (!entries.length) return false;
  for (const [key] of entries) delete settings.env[key];
  // The profile header rides on this project's wiring, so it goes when the
  // wiring does -- our line only, never the user's other headers.
  stripGatewayProfileHeader(settings.env);
  if (!Object.keys(settings.env).length) delete settings.env;
  writeSettings(file, settings);
  return true;
}

function reconcileRegisteredProjectWirings(targetBaseUrl, { confirm = false } = {}) {
  if (!ourBaseUrls().includes(targetBaseUrl)) throw new Error(`Cannot reconcile project wiring to unknown base URL: ${targetBaseUrl}`);
  const conflicting = registeredProjectWirings().filter(({ value }) => value !== targetBaseUrl);
  const reconciled = [];
  if (confirm) {
    for (const wiring of conflicting) {
      if (removeOwnedProjectWiring(wiring.file, targetBaseUrl)) reconciled.push(wiring);
    }
    registeredProjectWirings();
  }
  return { conflicting, reconciled };
}

function hasGatewayBaseUrl(settings) {
  return ourBaseUrls().includes(settings.env?.ANTHROPIC_BASE_URL);
}

function migrateLegacyProjectSettings() {
  const legacyFile = settingsPath('legacy-project');
  if (!fs.existsSync(legacyFile)) return { migrated: false };
  const legacy = readSettingsForWrite(legacyFile);
  if (!hasGatewayBaseUrl(legacy)) return { migrated: false };
  const entries = ownedGatewayEnvEntries(legacy.env);
  const legacyKeys = Object.entries(LEGACY_ENV_BLOCK)
    .filter(([key, value]) => String(legacy.env?.[key]) === String(value))
    .map(([key]) => key);
  if (entries.length === 0 && legacyKeys.length === 0) return { migrated: false };

  const localFile = settingsPath('project');
  const local = readSettingsForWrite(localFile);
  local.env = local.env || {};
  for (const [key, value] of entries) {
    if (local.env[key] === undefined) local.env[key] = value;
  }
  if (entries.length) writeSettings(localFile, local);

  const nextLegacy = structuredClone(legacy);
  nextLegacy.env = { ...(nextLegacy.env || {}) };
  for (const [key] of entries) delete nextLegacy.env[key];
  for (const key of legacyKeys) delete nextLegacy.env[key];
  if (!Object.keys(nextLegacy.env).length) delete nextLegacy.env;

  writeSettings(legacyFile, nextLegacy);
  const baseUrl = Object.fromEntries(entries).ANTHROPIC_BASE_URL;
  const mode = modeForBaseUrl(baseUrl);
  return { migrated: true, legacyFile, localFile, keys: [...entries.map(([key]) => key), ...legacyKeys], mode };
}

function cleanLegacyEnvSettings() {
  migrateLegacyProjectSettings();
  for (const scope of ['user', 'project']) {
    const file = settingsPath(scope);
    let settings;
    try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (!settings.env || !hasGatewayBaseUrl(settings)) continue;
    let changed = false;
    for (const [k, v] of Object.entries(LEGACY_ENV_BLOCK)) {
      if (String(settings.env[k]) === String(v)) {
        delete settings.env[k];
        changed = true;
      }
    }
    if (!changed) continue;
    if (!Object.keys(settings.env).length) delete settings.env;
    writeSettings(file, settings);
  }
}

function cleanLegacyGatewayModelCache() {
  let cache;
  try { cache = JSON.parse(fs.readFileSync(GATEWAY_MODELS_CACHE, 'utf8')); } catch { return false; }
  if (!ourBaseUrls().includes(cache.baseUrl) || !Array.isArray(cache.models)) return false;
  if (!cache.models.some((m) => m && typeof m.id === 'string'
    && isGatewayModelId(m.id) && /\[1m\]$/.test(m.id))) return false;
  cache.models = cache.models.map((m) => {
    if (!m || typeof m.id !== 'string' || !isGatewayModelId(m.id)) return m;
    return { ...m, id: m.id.replace(/\[1m\]$/, '') };
  });
  try {
    writeFileAtomically(GATEWAY_MODELS_CACHE, JSON.stringify(cache, null, 2) + '\n', { mode: 0o600 });
  } catch { return false; }
  return true;
}

function isWired() {
  return ourBaseUrls().includes(effectiveBaseUrl().value);
}

// SQ-343. The plugin's own id in Claude Code's enabledPlugins map. An installed
// copy lives at <config>/plugins/cache/<marketplace>/model-gateway/<version>, so
// the marketplace is read from that path; a checkout run from source falls back
// to the published marketplace name.
function gatewayPluginId(modulePath = __filename) {
  const parts = path.resolve(modulePath).split(path.sep);
  const index = parts.lastIndexOf('model-gateway');
  const marketplace = index >= 3 && parts[index - 2] === 'cache' ? parts[index - 1] : 'loadout';
  return `model-gateway@${marketplace}`;
}

// Whether Claude Code has this plugin turned off for the active tree. Claude Code
// merges enabledPlugins with the same precedence it uses for env (project-local,
// then project-shared, then user), so the first file that names the plugin with a
// boolean decides. Only an explicit `false` counts as disabled: a tree that never
// mentions the plugin keeps the behaviour it had before this check existed.
function gatewayPluginEnablement({ pluginId = gatewayPluginId() } = {}) {
  for (const source of SETTINGS_SOURCES) {
    const file = settingsPath(scopeForSource(source));
    let value;
    try { value = JSON.parse(fs.readFileSync(file, 'utf8'))?.enabledPlugins?.[pluginId]; } catch { continue; }
    if (typeof value === 'boolean') return { enabled: value, pluginId, source, file };
  }
  return { enabled: true, pluginId, source: null, file: null };
}

// SQ-345. The ANTHROPIC_BASE_URL a recorded project's sessions actually get from
// its own settings: settings.local.json shadows the committed settings.json, so
// the first of the two that defines it decides, exactly as Claude Code reads them.
function projectBaseUrl(project) {
  for (const [source, file] of [
    ['project-local', projectSettingsFile(project)],
    ['project-shared', path.join(project, '.claude', 'settings.json')],
  ]) {
    let value;
    try { value = JSON.parse(fs.readFileSync(file, 'utf8')).env?.ANTHROPIC_BASE_URL; } catch { continue; }
    if (typeof value === 'string') return { source, file, value };
  }
  return null;
}

// SQ-345. Read-only audit of the project wiring registry. `wired` holds every
// recorded project whose settings still route through one of this gateway's base
// URLs; `stale` holds the entries that no longer describe a wired project (the
// directory is gone, its settings point elsewhere, the entry is not an absolute
// path, or it repeats an earlier one). Unlike registeredProjectWirings() this
// never rewrites the registry: pruning is pruneProjectWiringRegistry(), which
// only an explicit flag reaches.
function projectWiringAudit() {
  const audit = { registry: PROJECT_WIRING_REGISTRY_PATH, exists: false, unreadable: null, wired: [], stale: [] };
  let recorded;
  try {
    const parsed = JSON.parse(fs.readFileSync(PROJECT_WIRING_REGISTRY_PATH, 'utf8'));
    audit.exists = true;
    recorded = parsed?.projects;
    if (!Array.isArray(recorded)) audit.unreadable = 'it has no "projects" array';
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      audit.exists = true;
      audit.unreadable = error.message;
    }
    return audit;
  }
  if (audit.unreadable) return audit;
  const seen = new Set();
  for (const entry of recorded) {
    if (typeof entry !== 'string' || !path.isAbsolute(entry)) {
      audit.stale.push({ entry, project: null, reason: 'invalid' });
      continue;
    }
    const project = path.normalize(entry);
    const key = registryKey(project);
    if (seen.has(key)) {
      audit.stale.push({ entry, project, reason: 'duplicate' });
      continue;
    }
    seen.add(key);
    let isDirectory = false;
    try { isDirectory = fs.statSync(project).isDirectory(); } catch {}
    if (!isDirectory) {
      audit.stale.push({ entry, project, reason: 'missing' });
      continue;
    }
    const definition = projectBaseUrl(project);
    if (!definition || !ourBaseUrls().includes(definition.value)) {
      audit.stale.push({ entry, project, reason: 'not-wired', value: definition?.value ?? null });
      continue;
    }
    audit.wired.push({ project, ...definition });
  }
  return audit;
}

// SQ-537. The model profile a project's own settings select, with the file that
// says so, or null. settings.local.json shadows the committed settings.json for
// the whole ANTHROPIC_CUSTOM_HEADERS key, exactly as projectBaseUrl() reads
// ANTHROPIC_BASE_URL, so the first of the two that defines the key decides.
function projectSelectedProfile(project) {
  for (const [source, file] of [
    ['project-local', projectSettingsFile(project)],
    ['project-shared', path.join(project, '.claude', 'settings.json')],
  ]) {
    let env;
    try { env = JSON.parse(fs.readFileSync(file, 'utf8')).env; } catch { continue; }
    if (!env || !Object.hasOwn(env, CUSTOM_HEADERS_ENV)) continue;
    const profile = gatewayProfileHeader(env);
    return profile ? { source, file, profile } : null;
  }
  return null;
}

// Every recorded project whose settings still route through this gateway,
// without rewriting the registry, so a disabled plugin can report stale wiring
// without touching any gateway state.
function projectsStillWired() {
  return projectWiringAudit().wired;
}

// SQ-345. Drops exactly the entries projectWiringAudit() reports as stale and
// keeps every wired one. Never called implicitly: doctor and wired-projects run
// it only for --prune-wired-projects. An unreadable registry is left as it is.
function pruneProjectWiringRegistry(audit = projectWiringAudit()) {
  if (!audit.exists || audit.unreadable || audit.stale.length === 0) return { pruned: [] };
  writeProjectWiringRegistry(audit.wired.map(({ project }) => project));
  return { pruned: audit.stale };
}

// The selected wiring scope owns compatibility switching. A committed project
// settings.json can still contain legacy wiring, but every new write belongs in
// settings.local.json.
const WRITABLE_SCOPE_BY_SOURCE = { 'project-local': 'project', 'project-shared': 'project', user: 'user' };

function modeForBaseUrl(value) {
  if (value === COMPAT_BASE_URL) return 'compat';
  // The pre-SQ-175 fixed URL is default-mode wiring written by this gateway; naming
  // its mode is what lets syncGatewayWiring rewrite it to this account's own port.
  if (value === DEFAULT_BASE_URL || value === LEGACY_DEFAULT_BASE_URL) return 'default';
  return null;
}

// isWired() honours a base URL from the environment or any settings file, so
// this has to see the same definitions. Reading only the selected scope made
// the two disagree the moment a project wired itself by hand: isWired() said
// yes, this returned null, and callers crashed on `current.scope`.
//
// Callers use the result to decide what to WRITE, so the answer describes the
// highest-precedence definition backed by a FILE, not whatever the calling
// shell happens to export. Taking the environment's mode would make `setup`
// rewrite the settings file to match a transient shell. A base URL that exists
// only in the environment is still reported, with scope null, so callers can
// skip the write and say why instead of throwing.
function wiredMode() {
  const effective = effectiveBaseUrl();
  for (const definition of [effective, ...effective.shadowed]) {
    const mode = modeForBaseUrl(definition.value);
    if (mode && definition.file) return { scope: WRITABLE_SCOPE_BY_SOURCE[definition.source], mode, source: definition.source, file: definition.file };
  }
  const environmentMode = modeForBaseUrl(effective.source === 'env' ? effective.value : null);
  return environmentMode ? { scope: null, mode: environmentMode, source: 'env', file: null } : null;
}


module.exports = {
  PARTIALLY_OWNED_ENV_KEYS,
  cleanLegacyEnvSettings, cleanLegacyGatewayModelCache, customHeadersWithProfile, effectiveBaseUrl, foreignBaseUrlForWrite,
  gatewayPluginEnablement, gatewayPluginId, gatewayProfileHeader, isForeignBaseUrl, isWired, ownedGatewayEnvEntries,
  projectSelectedProfile, projectsStillWired, projectWiringAudit, pruneProjectWiringRegistry,
  setGatewayProfileHeader, stripGatewayProfileHeader,
  migrateLegacyProjectSettings, readSettingsForWrite,
  reconcileRegisteredProjectWirings, recordProjectWiring, registeredProjectWirings,
  retireWiringModeConfig, selectedWiringScope, settingsPath, wiredMode, writeSettings,
};
