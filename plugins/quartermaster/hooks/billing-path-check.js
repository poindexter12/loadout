'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { claudeDir } = require('../lib/paths.js');
const { cachedProbe, digest, probeCacheDirectory } = require('../lib/probe-cache.js');

const SUBSCRIPTION_LABELS = Object.freeze({
  pro: 'Pro',
  max: 'Max',
  team: 'Team',
  enterprise: 'Enterprise',
});

function parseAuthStatus(stdout) {
  try {
    const status = JSON.parse(stdout);
    const subscriptionType = typeof status.subscriptionType === 'string'
      ? status.subscriptionType.toLowerCase()
      : null;
    return {
      apiKeyActive: typeof status.apiKeySource === 'string' && status.apiKeySource.length > 0,
      subscriptionType: Object.hasOwn(SUBSCRIPTION_LABELS, subscriptionType) ? subscriptionType : null,
    };
  } catch {
    return null;
  }
}

function authStatus(command, environment, run = spawnSync) {
  try {
    const result = run(command, ['auth', 'status', '--json'], {
      encoding: 'utf8',
      env: environment,
      timeout: 2000,
      windowsHide: true,
    });
    return result.status === 0 ? parseAuthStatus(result.stdout) : null;
  } catch {
    return null;
  }
}

function withoutApiKey(environment) {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => key !== 'ANTHROPIC_API_KEY'));
}

// `claude auth status` boots the whole CLI, and this hook needs it once or twice per start (SQ-478 fix b). Its answer
// changes only when the credential inputs change, so the cache splits them in two:
// - Inputs the hook can see are the KEY. Which auth variables are set (presence only: no credential value is read
//   into the cache or its key) and the config dir name the answer exactly, so setting or unsetting an API key is a
//   miss and runs live. That is the transition this warning exists for, so it is never answered from cache. The
//   mtimes of .credentials.json (file-stored logins) and settings.json (apiKeyHelper, env) are in the key too.
// - Inputs it cannot see are bounded by the TTL. On macOS a /login or /logout lands in the keychain, and
//   .claude.json is rewritten by every session, so neither can key the entry. Four hours bounds how long a
//   subscription change made that way can go unseen, and the stale read after that refreshes in the background.
// A null answer (the CLI failed or timed out) is never fresh: it is served once, silently, and refreshed.
const AUTH_STATUS_TTL_MS = 4 * 60 * 60 * 1000;
const AUTH_ENVIRONMENT_KEYS = Object.freeze([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
]);
const AUTH_STATUS_FILES = Object.freeze(['.credentials.json', 'settings.json']);

function authEnvironmentShape(command, environment) {
  return JSON.stringify([
    command,
    environment.CLAUDE_CONFIG_DIR || '',
    ...AUTH_ENVIRONMENT_KEYS.map((name) => Boolean(environment[name])),
  ]);
}

function authCacheKey(command, environment, fileSystem = fs) {
  const directory = claudeDir(environment);
  const mtimes = AUTH_STATUS_FILES.map((name) => {
    try {
      return fileSystem.statSync(path.join(directory, name)).mtimeMs;
    } catch (_) {
      return null;
    }
  });
  return digest(JSON.stringify([authEnvironmentShape(command, environment), mtimes]), 64);
}

// The entry name carries only the environment shape, so sessions with and without an API key keep separate entries
// instead of evicting each other, and the number of entries stays bounded by the shapes actually seen.
function authCacheName(command, environment) {
  return `auth-status-${digest(authEnvironmentShape(command, environment))}`;
}

// Detached-child entry point (lib/probe-cache.js runRefreshJob). The child inherits the hook's environment, so it
// rebuilds the same view and recomputes the key itself; no environment value travels on its command line.
function refreshAuthStatus(command, variant) {
  const environment = variant === 'configured' ? withoutApiKey(process.env) : process.env;
  return { key: authCacheKey(command, environment), value: authStatus(command, environment) };
}

function cachedAuthStatus(command, environment, variant, options = {}) {
  const directory = options.cacheDirectory === undefined ? probeCacheDirectory(environment) : options.cacheDirectory;
  if (!directory) return authStatus(command, environment, options.spawnSync);
  return cachedProbe({
    directory,
    name: authCacheName(command, environment),
    key: authCacheKey(command, environment, options.fileSystem),
    ttlMs: (status) => (status ? AUTH_STATUS_TTL_MS : 0),
    live: () => authStatus(command, environment, options.spawnSync),
    refresh: { module: __filename, exportName: 'refreshAuthStatus', args: [command, variant] },
    now: options.now,
    spawn: options.spawn,
    fileSystem: options.fileSystem,
  }).value;
}

function detectBillingPath(options = {}) {
  const environment = options.environment || process.env;
  const command = options.command || 'claude';
  const current = options.currentStatus || cachedAuthStatus(command, environment, 'current', options);
  if (!current?.apiKeyActive) return null;
  const configured = options.configuredStatus
    || cachedAuthStatus(command, withoutApiKey(environment), 'configured', options);
  return configured?.subscriptionType || null;
}

function warningStateFile(input, directory) {
  if (typeof input?.session_id !== 'string' || input.session_id.length === 0) return null;
  const digest = crypto.createHash('sha256').update(input.session_id).digest('hex');
  return path.join(directory, digest);
}

function markWarning(input, options = {}) {
  const directory = options.warningStateDirectory
    || path.join(os.tmpdir(), 'loadout', 'billing-path-warnings');
  const stateFile = warningStateFile(input, directory);
  if (!stateFile) return true;
  try {
    const fileSystem = options.fileSystem || fs;
    fileSystem.mkdirSync(path.dirname(stateFile), { recursive: true });
    fileSystem.writeFileSync(stateFile, '', { flag: 'wx' });
    return true;
  } catch (error) {
    return error?.code !== 'EEXIST';
  }
}

function buildWarning(input, options = {}) {
  const subscriptionType = detectBillingPath(options);
  if (!subscriptionType || !markWarning(input, options)) return '';
  const subscription = SUBSCRIPTION_LABELS[subscriptionType];
  const additionalContext = `PAY-PER-TOKEN BILLING ACTIVE: an API key is overriding the configured ${subscription} subscription. Remove the API key override before starting Claude Code to use the subscription seat.`;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } });
}

function main() {
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const output = buildWarning(input);
    if (output) process.stdout.write(output);
  } catch {
    return;
  }
}

if (require.main === module) main();

module.exports = {
  AUTH_STATUS_TTL_MS,
  authCacheKey,
  authCacheName,
  authStatus,
  cachedAuthStatus,
  refreshAuthStatus,
  buildWarning,
  detectBillingPath,
  markWarning,
  parseAuthStatus,
  withoutApiKey,
  warningStateFile,
};
