'use strict';

// ------------------------------------------------------------ model catalog
//
// sidequest (same marketplace) auto-discovers Codex models by reading this
// file: $CLAUDE_CONFIG_DIR/model-gateway/catalog.json. Shape is a frozen contract
// (see plugins/sidequest/lib/discovery.js) — don't change it casually.
//
// This module is the single definition of the catalog row/readiness shape.
// commands.js (CLI) and request-worker.js (shim) each used to carry a private
// copy, and the copies drifted: in each file some copies were unreachable dead
// code while the other file's live copy kept getting fixed. Unifying them is
// therefore NOT behaviour-neutral — the surviving definitions are the
// Antigravity-aware ones the worker had, so the CLI catalog path now emits
// `antigravity` model rows and an `antigravity` provider-readiness entry it
// previously dropped on the floor. That is intended: the CLI was silently
// under-reporting a backend the shim has served for several releases.
//
// The write/read shells around this (writeCatalog, readCatalog, catalogCommand)
// live in lib/commands.js only: the CLI writes the discovery cache alongside the
// catalog and reads the shim's model objects. request-worker.js once kept a
// second, never-called copy; SQ-35 removed it.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexAccountError, codexModelsFromCache, verifyCodexAccount } = require('./codex-auth.js');
const grokBackend = require('./grok-backend.js');
const { describeHiddenCopilotModels, hiddenCopilotModels, listCopilotModels, readCopilotCache } = require('./copilot-catalog.js');
const { codexBaseFromId, copilotBaseFromId } = require('./pins.js');
const {
  CODEX_FAMILY_RE, COPILOT_PREFIX, DISPATCH_MODEL_ID, GEMINI_PREFIX, GROK_PREFIX, PLUGIN_VERSION, PREFIX, STATE,
  codexContextWindow, codexTierVariants, copilotCachedModel, gatewayAdvertisedWindow, gatewayClientModelId,
  registerCodexCacheWindows, resolveGatewayModelPolicy,
} = require('./runtime.js');

const CATALOG_PATH = path.join(STATE, 'catalog.json');
const CATALOG_STALE_MS = 5 * 60 * 1000;
const CATALOG_SCHEMA_VERSION = 4;

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function catalogReadiness(readiness) {
  return {
    ready: readiness.ready,
    state: readiness.state,
    message: readiness.message,
    checks: readiness.checks,
  };
}

function providerReadiness(readiness) {
  return {
    ready: Boolean(readiness?.ready),
    state: typeof readiness?.state === 'string' ? readiness.state : 'unavailable',
    message: typeof readiness?.message === 'string' ? readiness.message : 'Readiness is unavailable.',
  };
}

// Claude Code's own model picker sometimes maps a gateway-prefixed
// id (like claude-gpt-5.6-terra) to a Claude family name — it renders
// "Fable 5" for a Terra run. Nothing we return here overrides that (verified:
// the response model field is "gpt-5.6-terra" and the model self-reports GPT-5,
// so the RUN is correct — only the card label lies). Native subagent model
// display isn't a supported feature (anthropics/claude-code#24094, not planned).
// The sidequest agent NAME (sidequest-exec-codex-gpt-5-6-terra-*) carries the
// true runtime, so don't chase the badge by editing display_name — it's a dead
// end. See SQ-202.
function displayName(id, backend = 'codex') {
  // Copilot rows carry the name /models gave them; the upstream id is only the
  // fallback for a row registered without one.
  if (backend === 'copilot') {
    const base = copilotBaseFromId(id) || id.replace(/\[1m\]$/, '');
    return `Copilot · ${copilotCachedModel(base)?.name || base}`;
  }
  if (backend === 'grok') return id.replace(/^grok-/, 'Grok ').replace(/-/g, ' ');
  if (backend === 'antigravity') return id.replace(/^gemini-/, 'Gemini ').replace(/\[1m\]$/, '') + ' (Antigravity)';
  return id.replace(/^gpt-/, 'GPT-').replace(/\[1m\]$/, '') + ' (Codex)';
}

function gatewayModel(id, backend = 'codex') {
  const policy = id === 'auto' ? null : resolveGatewayModelPolicy(id);
  if (id !== 'auto' && policy?.backend !== backend) return null;
  return {
    id: id === 'auto' ? DISPATCH_MODEL_ID : gatewayClientModelId(id),
    display_name: id === 'auto' ? 'Sidequest Dispatch (Codex)' : displayName(id, backend),
    type: 'model',
    max_input_tokens: gatewayAdvertisedWindow(id) || codexContextWindow(id),
  };
}

// Slugs keep the `codex-` backend name and so survive the id rename byte for
// byte: the board's route table pins slugs, and re-slugging would break every
// persisted route at once.
//
// Provider + base, dots→dashes, kept inside ^[a-z0-9][a-z0-9-]{1,31}$; on
// collision (or an over-length base) fall back to a short deterministic hash
// so the slug stays unique without depending on iteration order.
function slugFor(provider, base, used) {
  const providerPrefix = `${provider}-`;
  const providerBase = base.startsWith(providerPrefix) ? base.slice(providerPrefix.length) : base;
  let s = (providerPrefix + providerBase).toLowerCase()
    .replace(/\[1m\]$/, '')
    .replace(/\./g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!/^[a-z0-9]/.test(s)) s = 'x' + s;
  if (s.length > 32) {
    const hash = crypto.createHash('sha1').update(s).digest('hex').slice(0, 6);
    s = s.slice(0, 32 - 1 - hash.length) + '-' + hash;
  }
  let unique = s;
  let n = 2;
  while (used.has(unique)) {
    const suffix = '-' + n;
    unique = s.slice(0, Math.max(1, 32 - suffix.length)) + suffix;
    n++;
  }
  used.add(unique);
  return unique;
}

// "gpt-5.6-sol" -> "GPT-5.6 Sol", "gpt-5.3-codex-spark" -> "GPT-5.3 Codex Spark"
function labelFor(base) {
  const rest = base.replace(/^gpt-/, '');
  const m = rest.match(/^(\d+(?:\.\d+)?)(?:-(.+))?$/);
  if (!m) return 'GPT-' + rest.replace(/-/g, ' ');
  const [, ver, suffix] = m;
  const suffixLabel = suffix
    ? ' ' + suffix.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')
    : '';
  return `GPT-${ver}${suffixLabel}`;
}

// `base` is the BACKEND id, family segment included (`grok-4.5`, `gemini-3-pro`),
// which is why the branches match on the full provider prefix but slice only
// PREFIX back off. Slicing the matched prefix instead would strip the family
// segment and leave displayName() nothing to recognise — `claude-grok-4.5[1m]`
// would label as "4.5" rather than "Grok 4.5", and slugFor() re-adds the
// provider prefix itself, so nothing downstream wants it gone.
function modelCatalogDetails(id) {
  const codexBase = codexBaseFromId(id);
  if (codexBase && codexBase !== 'auto') {
    return { provider: 'codex', base: codexBase, label: labelFor(codexBase) };
  }
  if (typeof id === 'string' && id.startsWith(GROK_PREFIX)) {
    const base = id.slice(PREFIX.length).replace(/\[1m\]$/, '');
    return { provider: 'grok', base, label: displayName(base, 'grok') };
  }
  if (typeof id === 'string' && id.startsWith(GEMINI_PREFIX)) {
    const base = id.slice(PREFIX.length).replace(/\[1m\]$/, '');
    return { provider: 'antigravity', base, label: displayName(base, 'antigravity') };
  }
  const copilotBase = copilotBaseFromId(id);
  if (copilotBase) return { provider: 'copilot', base: copilotBase, label: displayName(id, 'copilot') };
  // Null is also what keeps SQ-536's user-named shortcuts OUT of catalog.json.
  // A shortcut row (`fast`, `fast[1m]`) carries no provider prefix, so it has
  // no catalog details, and buildCatalog drops every id whose details are null.
  // That is deliberate and must stay true: the board's route table pins catalog
  // slugs, and a slug for a name one tree's user invented would be a route no
  // other tree -- and no later version of that tree -- could resolve.
  return null;
}

function unavailableProviderReadiness(provider) {
  return {
    ready: false,
    state: 'unavailable',
    message: `${provider} readiness is unavailable.`,
  };
}

function getGrokReadiness({ readAuth = grokBackend.readGrokAuth } = {}) {
  try {
    readAuth();
    return {
      ready: true,
      state: 'ready',
      message: 'Grok CLI auth is present.',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Grok CLI auth is unavailable. Run `grok` and log in again.';
    return {
      ready: false,
      state: /invalid/i.test(message) ? 'auth-invalid' : 'auth-missing',
      message,
    };
  }
}

function providerCatalogReadiness(provider, readiness) {
  const source = readiness?.[provider] ?? (provider === 'codex' ? readiness : null);
  if (source) return providerReadiness(source);
  if (provider === 'grok') return getGrokReadiness();
  if (provider === 'copilot') return copilotCatalogRoster().readiness;
  // Antigravity has no local credential to probe: the proxy authenticates
  // per-request against the added Google account, so a static "ready" with the
  // instruction attached beats reporting a backend that works as unavailable.
  if (provider === 'antigravity') {
    return {
      ready: true,
      state: 'ready',
      message: 'Antigravity proxy readiness is checked per-request; run it with an added Google account.',
    };
  }
  return unavailableProviderReadiness(provider);
}

// ------------------------------------------------------------ Codex roster
//
// The Codex ids (US-9) this tree advertises, on the shim's
// /v1/models and so in catalog.json, are the models the tree's PINNED account
// last fetched into its own models_cache.json: listed models in the server's
// priority order, each followed by its tier variants (codexTierVariants: -fast
// always, -ultrafast only where allowlisted, the same rule the direct backend
// enforces). Hidden models (visibility "hide") are KEPT: "hide" only keeps a
// model out of the Codex CLI's own picker, the backend still serves it, and the
// board's route table pins slugs for some of them (codex-gpt-5-6-sol), so
// dropping them would break routed slugs at cutover. Non-gpt ids stay out: the
// router could not claim them back, and an advertised id the router misses
// would be sent to api.anthropic.com.
//
// When the pin is missing or the login on disk is another account, the roster
// is EMPTY and the readiness says why, with the CodexAccountError code as its
// state. There is deliberately no fallback: not models.json, not
// DEFAULT_MODELS. Rows from another source are rows this tree's account did
// not vouch for.
function codexCatalogRoster({
  statePath = STATE,
  homedir = os.homedir(),
  verifyAccount = verifyCodexAccount,
  readModels = codexModelsFromCache,
} = {}) {
  let account;
  let models;
  try {
    account = verifyAccount(statePath, { homedir });
    models = readModels({ codexHome: account.codexHome, homedir });
  } catch (error) {
    registerCodexCacheWindows([]);
    const known = error instanceof CodexAccountError && typeof error.code === 'string' && error.code;
    return {
      ids: [],
      models: [],
      readiness: {
        ready: false,
        state: known ? error.code : 'unavailable',
        message: error instanceof Error && error.message ? error.message : 'The pinned Codex account could not be read.',
      },
    };
  }
  const listed = (Array.isArray(models) ? models : [])
    .filter((model) => typeof model?.id === 'string' && CODEX_FAMILY_RE.test(model.id));
  registerCodexCacheWindows(listed);
  if (!listed.length) {
    const cachePath = path.join(account.codexHome, 'models_cache.json');
    return {
      ids: [],
      models: [],
      readiness: {
        ready: false,
        state: 'models-cache-empty',
        message: `The pinned Codex account (${account.email}) has no listable gpt-* models in ${cachePath}. Run \`CODEX_HOME=${account.codexHome} codex\` once so the Codex CLI fetches its model list.`,
      },
    };
  }
  return {
    ids: listed.flatMap((model) => [model.id, ...codexTierVariants(model.id)]),
    models: listed,
    readiness: {
      ready: true,
      state: 'ready',
      message: `Codex models are listed from the pinned account's (${account.email}) models_cache.json; requests use that login only.`,
    },
  };
}

// ------------------------------------------------------------ Copilot roster
//
// US-11: the `copilot-*` ids this tree advertises are the listable rows of the
// pinned GitHub login's copilot-models.json (lib/copilot-catalog.js), in the
// order /models returned them. Policy-gated rows stay in the cache but never
// list. As with Codex there is no fallback: an unpinned tree, or a cache some
// other login fetched, advertises no Copilot rows and the readiness says why.
// Rows whose window is under the client window Claude Code assumes (SQ-521)
// are not advertised either; `hidden` names them and the readiness says so.
// Listing also registers each row's window and name with runtime.js, which is
// what gatewayModel() and the policy table read.
function copilotCatalogRoster({ stateDir = STATE } = {}) {
  const { cache, state, pin, cacheLogin, reason, message: why } = readCopilotCache({ stateDir });
  const listed = listCopilotModels({ stateDir });
  const hidden = hiddenCopilotModels({ stateDir });
  const hiddenNote = describeHiddenCopilotModels(hidden);
  const ids = listed.map((model) => `${COPILOT_PREFIX}${model.id}`);
  if (state === 'not_pinned') {
    // A pin file that exists but is unusable (incomplete, malformed,
    // unreadable, a symlink) is named with copilot-auth's reason, not reported
    // as "no pin".
    const unusable = reason && reason !== 'pin_missing' && why;
    return {
      ids,
      models: listed,
      hidden,
      readiness: {
        ready: false,
        state,
        ...(reason ? { reason } : {}),
        message: unusable || 'No GitHub Copilot account is pinned for this tree. Run `model-gateway copilot-account login`.',
      },
    };
  }
  if (state === 'pin_mismatch') {
    return {
      ids,
      models: listed,
      hidden,
      readiness: {
        ready: false,
        state,
        message: `copilot-models.json was fetched for ${cacheLogin || 'another account'}, but this tree is pinned to ${pin.githubLogin}. Run \`model-gateway copilot-models refresh\`.`,
      },
    };
  }
  if (!cache || !listed.length) {
    // Every usable row is under the window floor: refreshing will not help.
    if (cache && hidden.length) {
      return {
        ids,
        models: listed,
        hidden,
        readiness: {
          ready: false,
          state: 'models-cache-empty',
          reason: 'models_below_window_floor',
          message: `The pinned Copilot account (${pin.githubLogin}) lists no models: ${hiddenNote}. Claude Code would overflow them before it auto-compacts.`,
        },
      };
    }
    return {
      ids,
      models: listed,
      hidden,
      readiness: {
        ready: false,
        state: 'models-cache-empty',
        ...(reason ? { reason } : {}),
        message: `${why ? `${why} ` : ''}The pinned Copilot account (${pin.githubLogin}) has no listable models cached. Run \`model-gateway copilot-models refresh\`.`,
      },
    };
  }
  return {
    ids,
    models: listed,
    hidden,
    readiness: {
      ready: true,
      state: 'ready',
      message: `Copilot models are listed from the pinned account's (${pin.githubLogin}) copilot-models.json; requests use that login only.${hiddenNote ? ` Not listed: ${hiddenNote}.` : ''}`,
    },
  };
}

// `reportProviders` names providers whose readiness the catalog carries even
// with no rows, so a direct-mode tree whose Codex account is unpinned or
// mismatched still tells sidequest WHY Codex is absent (providers.codex with
// ready false) instead of silently dropping the provider.
function buildCatalog(ids, readiness = null, { reportProviders = [] } = {}) {
  const used = new Set();
  const models = ids
    .map((id) => ({ id, details: modelCatalogDetails(id) }))
    .filter(({ details }) => details)
    .map(({ id, details }) => ({
      slug: slugFor(details.provider, details.base, used),
      // gatewayClientModelId is the picker id for EVERY provider, not just
      // Codex: it is what re-attaches the `[1m]` long-context suffix, so a
      // provider-conditional id here silently published unselectable rows.
      id: gatewayClientModelId(id),
      label: details.label,
      provider: details.provider,
    }));
  const providers = Object.fromEntries(
    [...new Set([...models.map((model) => model.provider), ...reportProviders])].map((provider) => [provider, providerCatalogReadiness(provider, readiness)]),
  );
  return {
    schemaVersion: CATALOG_SCHEMA_VERSION,
    source: 'model-gateway',
    updatedAt: new Date().toISOString(),
    writtenBy: PLUGIN_VERSION,
    providers,
    codexReadiness: providers.codex ?? null,
    models,
  };
}

module.exports = {
  CATALOG_PATH,
  CATALOG_SCHEMA_VERSION,
  CATALOG_STALE_MS,
  buildCatalog,
  catalogReadiness,
  codexCatalogRoster,
  copilotCatalogRoster,
  displayName,
  gatewayModel,
  getGrokReadiness,
  labelFor,
  modelCatalogDetails,
  providerCatalogReadiness,
  providerReadiness,
  readJsonFile,
  slugFor,
  unavailableProviderReadiness,
};
