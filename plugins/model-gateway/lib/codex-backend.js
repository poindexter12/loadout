'use strict';

// Direct Codex backend (US-9, wave 2). Anthropic Messages in, ChatGPT Codex
// Responses out, and the Responses SSE stream translated back into Anthropic
// events. This does what claude-code-proxy did for gpt-* models, but with THIS
// tree's pinned Codex login (lib/codex-auth.js) instead of the proxy's one
// shared login.
//
// Request shape. The Lite lane body reproduces what claude-code-proxy v0.1.51
// sent, as captured in SQ-477 (normal, -fast, -ultrafast, both tool turns,
// overflow), byte for byte including key order:
//   - tools go in a leading developer `additional_tools` input item, the
//     system prompt becomes a developer message after it;
//   - parallel_tool_calls false, store false, stream true, text.verbosity low,
//     client_metadata carries the Lite flag, prompt_cache_key = session id;
//   - with an effort: include reasoning.encrypted_content and
//     reasoning {effort, summary auto, context all_turns}; without one, only
//     reasoning {context all_turns} (capture 12);
//   - the additional_tools entries and function_call arguments are emitted
//     with sorted keys, which is how the proxy's serde_json Value serialised
//     them, so a session's cached prompt prefix survives the cutover.
// Effort comes from output_config.effort, then from the thinking budget
// (< 4096 low, < 16384 medium, < 32768 high, else xhigh), then from the
// caller's model default (forwardCodex reads default_reasoning_level from the
// account's models_cache.json). `-fast` asks for service_tier "priority" on any
// model and `-ultrafast` for "ultrafast" only on ULTRAFAST_MODELS (the proxy's
// model_allowlist.rs list, unchanged upstream at 0.1.51); any other
// `-ultrafast` is refused with 400 instead of being silently downgraded.
// A request carrying Anthropic's hosted web_search tool runs on the full lane
// instead (the Lite lane rejects hosted tools): top-level instructions and
// tools, no Lite flag, and luna models move to their sol sibling, as the proxy
// does (mod.rs apply_model_lane_for_request).
//
// Reasoning replay. Each Responses reasoning item becomes a thinking block whose
// signature carries the item, so the next turn can replay it:
//   mgw:codex:v1:<account tag>:<base64url(reasoning id)>:<encrypted_content>
// <account tag> is the first 16 hex characters of
// sha256("model-gateway codex account\0" + chatgpt account id). A signature
// minted under one Codex account is foreign to every other one and is dropped
// rather than replayed into it. The proxy's own format,
//   ccp:codex:v1:<base64url(reasoning id)>:<encrypted_content>
// (reasoning_signature.rs) names no account, and the proxy minted it under
// ~/.config/claude-code-proxy's login whichever tree it served, so it is
// dropped too: work/personal separation (US-9) means no ciphertext this tree's
// pinned account did not mint ever reaches its endpoint, and SQ-477 showed a
// turn works, and its cache holds, without the reasoning items. Any other
// signature (Anthropic's own, an untagged, malformed or oversized one) drops
// its thinking block the same way. Every reasoning item in a request is
// therefore this account's own; if the backend still answers
// invalid_encrypted_content, forwardCodex retries once with every reasoning
// item removed, so the retry carries strictly less than the first attempt.
//
// Response. A 2xx stream is held, unwritten, until its first output item, so a
// failure the backend reports before any output still gets a real HTTP status:
// context_length_exceeded becomes 413 request_too_large, usage limits 429.
// HTTP 429 becomes rate_limit_error with Retry-After taken from the upstream
// retry-after header, else the error's own reset clock, else
// x-codex-primary-reset-after-seconds, else the secondary window; a spent usage
// window also sends x-should-retry: false, because it does not reopen on a
// client backoff. Non-streaming requests run the same translation and return
// one assembled message.

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { StringDecoder } = require('node:string_decoder');
const codexAuth = require('./codex-auth.js');
const { CODEX_ULTRAFAST_MODELS } = require('./runtime.js');
const { sanitizeToolSchemas } = require('./tool-schema.js');

const CODEX_ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses';
const CODEX_ENDPOINT_ENV = 'CODEX_GATEWAY_CODEX_ENDPOINT';
// One list for the catalog's -ultrafast rows and this file's 400 refusal, so
// the two cannot drift (runtime.js, from the proxy's model_allowlist.rs).
const ULTRAFAST_MODELS = CODEX_ULTRAFAST_MODELS;
const FULL_LANE_WEB_SEARCH_MODELS = Object.freeze({ 'gpt-5.6-luna': 'gpt-5.6-sol', 'gpt-6-luna': 'gpt-6-sol' });
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const SIGNATURE_PREFIX = 'mgw:codex:v1:';
const PROXY_SIGNATURE_PREFIX = 'ccp:codex:v1:';
const MAX_REASONING_ID_BYTES = 4 * 1024;
const MAX_ENCRYPTED_CONTENT_BYTES = 8 * 1024 * 1024;
const LITE_CLIENT_METADATA = 'ws_request_header_x_openai_internal_codex_responses_lite';
const BILLING_HEADER_PREFIX = 'x-anthropic-billing-header:';
const ORIGINATOR = 'codex_cli_rs';
const UPSTREAM_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_ERROR_BODY_BYTES = 1024 * 1024;
const TOOL_RESULT_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const SESSION_HEADER_SAFE = /^[A-Za-z0-9._:-]{1,200}$/;

class CodexRequestError extends Error {
  constructor(status, type, message) {
    super(message);
    this.name = 'CodexRequestError';
    this.status = status;
    this.type = type;
  }
}

function codexEndpoint(env = process.env) {
  return typeof env[CODEX_ENDPOINT_ENV] === 'string' && env[CODEX_ENDPOINT_ENV] ? env[CODEX_ENDPOINT_ENV] : CODEX_ENDPOINT;
}

// ---------------------------------------------------------------------------
// Model and tier
// ---------------------------------------------------------------------------

function resolveCodexModel(model) {
  const id = typeof model === 'string' ? model : '';
  const refuse = (message) => new CodexRequestError(400, 'invalid_request_error', `model-gateway: ${message}`);
  if (id.endsWith('-ultrafast')) {
    const base = id.slice(0, -'-ultrafast'.length);
    if (!ULTRAFAST_MODELS.includes(base)) {
      throw refuse(`${base || id} does not offer the ultrafast service tier. Use ${base ? `${base}-fast (priority) or ` : ''}one of ${ULTRAFAST_MODELS.map((name) => `${name}-ultrafast`).join(', ')}.`);
    }
    return { model: base, serviceTier: 'ultrafast' };
  }
  if (id.endsWith('-fast') && id.length > '-fast'.length) return { model: id.slice(0, -'-fast'.length), serviceTier: 'priority' };
  if (!id) throw refuse('no Codex model was named.');
  return { model: id, serviceTier: null };
}

// ---------------------------------------------------------------------------
// Reasoning signatures
// ---------------------------------------------------------------------------

// A signature namespace names the backend that minted a reasoning replay and
// the account it minted it for: signatures read `${prefix}${tag}:...`, where
// prefix is `mgw:<provider>:v1:` and tag is the first 16 hex characters of
// sha256("model-gateway <provider> account\0" + identity). Codex's namespace is
// ('codex', chatgpt account id), exactly the format described in the header;
// the Copilot backend (lib/copilot-backend.js) uses ('copilot', GitHub login).
// A signature from any other namespace, or from another account in the same
// one, never decodes, so it is never replayed.
const PROVIDER_NAME = /^[a-z][a-z0-9-]*$/;

function reasoningSignatureNamespace(provider, identity) {
  if (typeof provider !== 'string' || !PROVIDER_NAME.test(provider)) {
    throw new TypeError('reasoningSignatureNamespace needs a lowercase provider name');
  }
  return Object.freeze({
    provider,
    prefix: `mgw:${provider}:v1:`,
    tag: crypto.createHash('sha256')
      .update(`model-gateway ${provider} account\0${identity == null ? '' : String(identity)}`)
      .digest('hex')
      .slice(0, 16),
  });
}

// Codex callers pass { accountId }; other backends pass their own namespace.
function signatureNamespace({ accountId, namespace } = {}) {
  return namespace || reasoningSignatureNamespace('codex', accountId);
}

function encodeReasoningSignature(replay, options = {}) {
  const id = replay?.id;
  const encryptedContent = replay?.encryptedContent;
  if (typeof id !== 'string' || !id || Buffer.byteLength(id) > MAX_REASONING_ID_BYTES) return null;
  if (typeof encryptedContent !== 'string' || !encryptedContent || encryptedContent.length > MAX_ENCRYPTED_CONTENT_BYTES) return null;
  const namespace = signatureNamespace(options);
  return `${namespace.prefix}${namespace.tag}:${Buffer.from(id, 'utf8').toString('base64url')}:${encryptedContent}`;
}

function decodeReasoningId(encoded) {
  if (!encoded || encoded.length > Math.ceil(MAX_REASONING_ID_BYTES / 3) * 4 || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64url');
  // Node's decoder is lenient; insist on the canonical encoding and valid UTF-8.
  if (!bytes.length || bytes.length > MAX_REASONING_ID_BYTES || bytes.toString('base64url') !== encoded) return null;
  const id = bytes.toString('utf8');
  return Buffer.from(id, 'utf8').equals(bytes) ? id : null;
}

// Returns { id, encryptedContent, source } or null when the signature is not a
// reasoning replay this account can use.
function decodeReasoningSignature(signature, options = {}) {
  if (typeof signature !== 'string') return null;
  const namespace = signatureNamespace(options);
  let rest;
  let source;
  if (signature.startsWith(namespace.prefix)) {
    rest = signature.slice(namespace.prefix.length);
    const separator = rest.indexOf(':');
    if (separator < 0 || rest.slice(0, separator) !== namespace.tag) return null;
    rest = rest.slice(separator + 1);
    source = 'gateway';
  } else {
    // Untagged material, the proxy's ccp:codex:v1 included: no account vouches
    // for it, so it is never replayed (see the header).
    return null;
  }
  const separator = rest.indexOf(':');
  if (separator <= 0) return null;
  const id = decodeReasoningId(rest.slice(0, separator));
  const encryptedContent = rest.slice(separator + 1);
  if (!id || !encryptedContent || encryptedContent.length > MAX_ENCRYPTED_CONTENT_BYTES) return null;
  return { id, encryptedContent, source };
}

// ---------------------------------------------------------------------------
// Request translation
// ---------------------------------------------------------------------------

function sortedKeys(value) {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = sortedKeys(value[key]);
  }
  return out;
}

function inputText(text) {
  return { type: 'input_text', text };
}

function systemText(system) {
  const texts = typeof system === 'string'
    ? [system]
    : Array.isArray(system)
      // Claude Code's per-request billing header block would change the
      // prompt prefix on every request and defeat prompt caching.
      ? system.flatMap((block) => (block && typeof block.text === 'string' && !block.text.startsWith(BILLING_HEADER_PREFIX) ? [block.text] : []))
      : [];
  return texts.join('\n\n');
}

function imageUrl(source) {
  if (source?.type === 'url') return typeof source.url === 'string' && source.url ? source.url : null;
  if (source?.type === 'base64' && typeof source.media_type === 'string' && typeof source.data === 'string' && source.data) {
    return `data:${source.media_type};base64,${source.data}`;
  }
  return null;
}

function unsupportedBlock(block) {
  return `[unsupported content block omitted: ${typeof block?.type === 'string' ? block.type : 'unknown'}]`;
}

function toolResultImage(block) {
  const source = block?.source;
  if (source?.type === 'url' && typeof source.url === 'string') return { text: '[image omitted: url]' };
  if (source?.type === 'base64' && TOOL_RESULT_IMAGE_TYPES.has(source.media_type) && typeof source.data === 'string') {
    const compact = source.data.replace(/\s+/g, '');
    if (compact && /^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
      const canonical = Buffer.from(compact, 'base64').toString('base64');
      if (canonical) return { image: `data:${source.media_type};base64,${canonical}` };
    }
  }
  return { text: unsupportedBlock(block) };
}

function toolResultPart(block) {
  if (typeof block === 'string') return { text: block };
  if (block?.type === 'text') return typeof block.text === 'string' ? { text: block.text } : { text: unsupportedBlock(block) };
  if (block?.type === 'image') return toolResultImage(block);
  return { text: unsupportedBlock(block) };
}

function toolResultOutput(block) {
  const content = block?.content;
  const parts = typeof content === 'string' ? [{ text: content }] : Array.isArray(content) ? content.map(toolResultPart) : [];
  if (block?.is_error === true) parts.unshift({ text: '[tool execution error]' });
  if (!parts.some((part) => part.image)) return parts.map((part) => part.text).join('\n');
  return parts.map((part) => (part.image ? { type: 'input_image', image_url: part.image } : inputText(part.text)));
}

function messageBlocks(message) {
  if (typeof message?.content === 'string') return [{ type: 'text', text: message.content }];
  return Array.isArray(message?.content) ? message.content : [];
}

function appendUserMessage(input, blocks) {
  let parts = [];
  const flush = () => {
    if (parts.length) input.push({ type: 'message', role: 'user', content: parts });
    parts = [];
  };
  for (const block of blocks) {
    if (typeof block === 'string') {
      if (block) parts.push(inputText(block));
    } else if (block?.type === 'text') {
      if (typeof block.text === 'string' && block.text) parts.push(inputText(block.text));
    } else if (block?.type === 'image') {
      const url = imageUrl(block.source);
      parts.push(url ? { type: 'input_image', image_url: url } : inputText('[image omitted: unsupported source]'));
    } else if (block?.type === 'tool_result') {
      flush();
      input.push({ type: 'function_call_output', call_id: String(block.tool_use_id ?? ''), output: toolResultOutput(block) });
    } else if (block && typeof block === 'object') {
      parts.push(inputText(unsupportedBlock(block)));
    }
  }
  flush();
}

function appendAssistantMessage(input, blocks, { accountId, namespace, dropReasoning }) {
  let parts = [];
  const flush = () => {
    if (parts.length) input.push({ type: 'message', role: 'assistant', content: parts });
    parts = [];
  };
  for (const block of blocks) {
    if (typeof block === 'string') {
      if (block) parts.push({ type: 'output_text', text: block });
    } else if (block?.type === 'text') {
      if (typeof block.text === 'string' && block.text) parts.push({ type: 'output_text', text: block.text });
    } else if (block?.type === 'tool_use') {
      flush();
      input.push({
        type: 'function_call',
        call_id: String(block.id ?? ''),
        name: String(block.name ?? ''),
        arguments: JSON.stringify(sortedKeys(block.input ?? {})),
      });
    } else if (block?.type === 'thinking' && !dropReasoning) {
      // Unknown, foreign, or malformed signatures drop the block: the backend
      // refuses an encrypted_content it cannot verify.
      const replay = decodeReasoningSignature(block.signature, { accountId, namespace });
      if (!replay) continue;
      flush();
      input.push({ type: 'reasoning', id: replay.id, summary: [], encrypted_content: replay.encryptedContent });
    }
    // redacted_thinking, server tool blocks and the like carry nothing Codex
    // can use and are dropped, as the proxy does.
  }
  flush();
}

function translateInput(payload, options = {}) {
  const input = [];
  for (const message of Array.isArray(payload?.messages) ? payload.messages : []) {
    if (message?.role === 'assistant') appendAssistantMessage(input, messageBlocks(message), options);
    else appendUserMessage(input, messageBlocks(message));
  }
  return input;
}

function isHostedWebSearch(tool) {
  return typeof tool?.type === 'string' && tool.type.startsWith('web_search_');
}

function hasHostedWebSearch(payload) {
  return Array.isArray(payload?.tools) && payload.tools.some(isHostedWebSearch);
}

function stringList(values) {
  return Array.isArray(values) ? values.filter((value) => typeof value === 'string') : [];
}

// hostedTools false (translateResponsesRequest) drops Anthropic's hosted web
// search instead of mapping it to the ChatGPT backend's web_search tool.
function translateTools(tools, { lite, hostedTools = true }) {
  if (!Array.isArray(tools)) return [];
  return sanitizeToolSchemas(tools).flatMap((tool) => {
    if (!tool || typeof tool !== 'object') return [];
    if (isHostedWebSearch(tool)) {
      if (!hostedTools) return [];
      const allowed = stringList(tool.allowed_domains);
      const blocked = stringList(tool.blocked_domains);
      const filters = {
        ...(allowed.length ? { allowed_domains: allowed } : {}),
        ...(blocked.length ? { blocked_domains: blocked } : {}),
      };
      return [{
        type: 'web_search',
        external_web_access: true,
        search_content_types: ['text', 'image'],
        ...(Object.keys(filters).length ? { filters } : {}),
      }];
    }
    if (typeof tool.name !== 'string' || !tool.name) return [];
    const parameters = tool.input_schema && typeof tool.input_schema === 'object'
      ? tool.input_schema
      : { type: 'object', properties: {} };
    const fn = {
      type: 'function',
      name: tool.name,
      ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
      parameters: sortedKeys(parameters),
      strict: false,
    };
    return [lite ? sortedKeys(fn) : fn];
  });
}

function translateToolChoice(payload, hostedWebSearch) {
  const choice = payload?.tool_choice;
  const modes = { auto: 'auto', none: 'none', any: 'required', required: 'required' };
  if (typeof choice === 'string') return modes[choice] || 'auto';
  if (!choice || typeof choice !== 'object') return undefined;
  const type = typeof choice.type === 'string' ? choice.type : 'auto';
  if (modes[type]) return modes[type];
  if (type !== 'tool') return undefined;
  const name = typeof choice.name === 'string' ? choice.name : '';
  const forcesWebSearch = (payload.tools || []).some((tool) => isHostedWebSearch(tool) && tool.name === name);
  if (forcesWebSearch) return hostedWebSearch ? { type: 'allowed_tools', mode: 'required', tools: [{ type: 'web_search' }] } : 'auto';
  return { type: 'function', name };
}

function parallelToolCalls(payload) {
  const disabled = payload?.tool_choice?.disable_parallel_tool_use;
  return typeof disabled === 'boolean' ? !disabled : true;
}

function budgetEffort(thinking) {
  if (thinking?.type !== 'enabled') return null;
  const budget = Number(thinking.budget_tokens);
  if (!Number.isFinite(budget) || budget <= 0) return null;
  if (budget < 4096) return 'low';
  if (budget < 16384) return 'medium';
  if (budget < 32768) return 'high';
  return 'xhigh';
}

function resolveEffort(payload, defaultEffort) {
  const explicit = payload?.output_config?.effort;
  if (EFFORTS.includes(explicit)) return explicit;
  return budgetEffort(payload?.thinking) || (typeof defaultEffort === 'string' && defaultEffort ? defaultEffort : null);
}

function strictSchema(schema) {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) out[key] = strictSchema(value);
  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
    out.required = Object.keys(schema.properties);
  }
  return out;
}

function textFormat(payload) {
  const format = payload?.output_config?.format;
  if (!format || typeof format !== 'object') return undefined;
  if (format.type === 'json_schema' && format.schema && typeof format.schema === 'object') {
    return { type: 'json_schema', name: typeof format.name === 'string' && format.name ? format.name : 'response', schema: strictSchema(format.schema), strict: true };
  }
  if (format.type === 'json_object') return { type: 'json_object' };
  return { type: 'text' };
}

// Anthropic Messages payload -> Codex Responses body. Throws CodexRequestError
// (400) for a model/tier the backend must not be asked for.
function translateRequest(payload, model, options = {}) {
  const { sessionId = null, accountId, defaultEffort = null, dropReasoning = false } = options;
  const resolved = resolveCodexModel(model);
  const hostedWebSearch = hasHostedWebSearch(payload);
  const lite = !hostedWebSearch;
  const instructions = systemText(payload?.system);
  const tools = translateTools(payload?.tools, { lite });
  const messages = translateInput(payload, { accountId, namespace: options.namespace, dropReasoning });

  // Key order follows the proxy's ResponsesRequest struct.
  const body = { model: hostedWebSearch ? (FULL_LANE_WEB_SEARCH_MODELS[resolved.model] || resolved.model) : resolved.model };
  if (lite) {
    const prefix = [];
    if (tools.length) prefix.push({ type: 'additional_tools', role: 'developer', tools });
    if (instructions) prefix.push({ type: 'message', role: 'developer', content: [inputText(instructions)] });
    body.input = [...prefix, ...messages];
  } else {
    if (instructions) body.instructions = instructions;
    body.input = messages;
    if (tools.length) body.tools = tools;
  }
  const toolChoice = translateToolChoice(payload, hostedWebSearch);
  if (toolChoice !== undefined) body.tool_choice = toolChoice;
  body.store = false;
  body.stream = true;
  // Responses Lite rejects parallel_tool_calls: true.
  body.parallel_tool_calls = lite ? false : parallelToolCalls(payload);
  const effort = resolveEffort(payload, defaultEffort);
  if (effort) body.include = ['reasoning.encrypted_content'];
  if (lite) body.client_metadata = { [LITE_CLIENT_METADATA]: 'true' };
  if (resolved.serviceTier) body.service_tier = resolved.serviceTier;
  if (sessionId) body.prompt_cache_key = String(sessionId);
  const format = textFormat(payload);
  body.text = format ? { verbosity: 'low', format } : { verbosity: 'low' };
  if (effort) body.reasoning = lite ? { effort, summary: 'auto', context: 'all_turns' } : { effort, summary: 'auto' };
  else if (lite) body.reasoning = { context: 'all_turns' };
  return body;
}

// Anthropic Messages payload -> a plain OpenAI Responses body, for a backend
// that speaks the public Responses API rather than the ChatGPT Codex lanes
// (the Copilot backend's `responses` endpoint). It reuses the Codex translation
// of messages, images, tool calls and results, tools, tool_choice, effort and
// output format, and none of the Codex-only shape: no Lite lane, no -fast or
// -ultrafast tiers, no prompt_cache_key or text.verbosity, and no hosted web
// search (dropped, like any tool such a backend cannot run). Thinking blocks
// replay only when their signature decodes under `namespace`
// (reasoningSignatureNamespace); every other signature drops its block.
function translateResponsesRequest(payload, model, options = {}) {
  const { namespace, defaultEffort = null, dropReasoning = false } = options;
  if (!namespace || typeof namespace.prefix !== 'string' || typeof namespace.tag !== 'string') {
    throw new TypeError('translateResponsesRequest needs a reasoning signature namespace');
  }
  if (typeof model !== 'string' || !model) {
    throw new CodexRequestError(400, 'invalid_request_error', 'model-gateway: no upstream model was named.');
  }
  const instructions = systemText(payload?.system);
  const tools = translateTools(payload?.tools, { lite: false, hostedTools: false });
  const body = { model };
  if (instructions) body.instructions = instructions;
  body.input = translateInput(payload, { namespace, dropReasoning });
  if (tools.length) {
    body.tools = tools;
    const toolChoice = translateToolChoice(payload, false);
    if (toolChoice !== undefined) body.tool_choice = toolChoice;
    body.parallel_tool_calls = parallelToolCalls(payload);
  }
  body.store = false;
  body.stream = true;
  const effort = resolveEffort(payload, defaultEffort);
  if (effort) {
    body.include = ['reasoning.encrypted_content'];
    body.reasoning = { effort, summary: 'auto' };
  }
  const format = textFormat(payload);
  if (format) body.text = { format };
  return body;
}

function isLiteBody(body) {
  return body?.client_metadata?.[LITE_CLIENT_METADATA] === 'true';
}

function codexHeaders({ accessToken, accountId, sessionId = null, lite = true }) {
  const session = typeof sessionId === 'string' && SESSION_HEADER_SAFE.test(sessionId) ? sessionId : crypto.randomUUID();
  // x-codex-beta-features (remote_compaction_v2) is deliberately not sent: it
  // turns on server-side compaction items this translator does not handle.
  return {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    authorization: `Bearer ${accessToken}`,
    originator: ORIGINATOR,
    'openai-beta': 'responses=experimental',
    ...(lite ? { 'x-openai-internal-codex-responses-lite': 'true' } : {}),
    'chatgpt-account-id': accountId,
    'session-id': session,
    'x-client-request-id': session,
    'x-codex-window-id': `${session}:0`,
    'user-agent': ORIGINATOR,
  };
}

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

function errorTypeForStatus(status) {
  if (status === 400 || status === 422) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 413) return 'request_too_large';
  if (status === 429) return 'rate_limit_error';
  if (status === 529) return 'overloaded_error';
  return 'api_error';
}

function nonEmpty(value) {
  return typeof value === 'string' && value ? value : null;
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  const value = key === undefined ? undefined : headers[key];
  return Array.isArray(value) ? value[0] : value;
}

function wholeSeconds(value) {
  const numeric = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(numeric) && numeric >= 0 ? Math.ceil(numeric) : null;
}

function retryAfterFrom(headers, error) {
  const direct = headerValue(headers, 'retry-after');
  if (direct !== undefined && String(direct).trim()) return String(direct).trim();
  const candidates = [
    wholeSeconds(error?.resets_in_seconds),
    wholeSeconds(error?.retry_after_seconds),
    wholeSeconds(error?.retry_after),
    wholeSeconds(headerValue(headers, 'x-codex-primary-reset-after-seconds')),
    wholeSeconds(headerValue(headers, 'x-codex-secondary-reset-after-seconds')),
  ];
  const seconds = candidates.find((value) => value !== null);
  return seconds === undefined ? null : String(seconds);
}

// `source` is an SSE event ({type:'error', ...} or response.failed) or a parsed
// HTTP error body; `status` is the HTTP status when there is one. `label` names
// the backend in the fallback message (another Responses backend passes its own).
function classifyCodexFailure(source, { status: httpStatus = null, headers = {}, label = 'Codex' } = {}) {
  const error = source?.error && typeof source.error === 'object'
    ? source.error
    : source?.response?.error && typeof source.response.error === 'object'
      ? source.response.error
      : {};
  const code = nonEmpty(error.code) || nonEmpty(source?.code);
  const errorType = nonEmpty(error.type);
  const detail = source?.detail;
  const message = nonEmpty(error.message) || nonEmpty(source?.message) || nonEmpty(source?.error)
    || nonEmpty(detail) || nonEmpty(detail?.message) || `${label} upstream error`;
  const lower = message.toLowerCase();
  const contextOverflow = code === 'context_length_exceeded' || lower.includes('context window') || lower.includes('context length exceeded');
  const usageLimit = errorType === 'usage_limit_reached' || code === 'usage_limit_reached';
  const explicit = Number.isInteger(httpStatus) && httpStatus >= 400
    ? httpStatus
    : Number.isInteger(Number(error.status)) && Number(error.status) >= 400 ? Number(error.status) : null;
  let status;
  if (contextOverflow) status = 413;
  else if (usageLimit || code === 'insufficient_quota' || code === 'rate_limit_exceeded') status = 429;
  else if (explicit) status = explicit;
  else if (code === 'usage_not_included') status = 403;
  else if (['cyber_policy', 'invalid_prompt', 'bio_policy', 'invalid_encrypted_content'].includes(code) || errorType === 'invalid_request_error') status = 400;
  else if (code === 'server_is_overloaded' || code === 'slow_down' || lower.includes('overloaded')) status = 529;
  else if (lower.includes('rate limit')) status = 429;
  // An unclassified response.failed is transient, as native Codex treats it.
  else status = 503;
  return {
    status,
    type: errorTypeForStatus(status),
    code,
    message,
    contextOverflow,
    usageLimit,
    retryAfter: status === 429 ? retryAfterFrom(headers, error) : null,
  };
}

function isFailureEvent(event) {
  return event?.type === 'error' || event?.type === 'response.failed' || event?.response?.status === 'failed';
}

function isTerminalEvent(event) {
  return event?.type === 'response.completed' || event?.type === 'response.done' || event?.type === 'response.incomplete';
}

function isOutputEvent(event) {
  const type = typeof event?.type === 'string' ? event.type : '';
  return type.startsWith('response.output_') || type.startsWith('response.reasoning')
    || type.startsWith('response.function_call') || type.startsWith('response.content_part')
    || type.startsWith('response.refusal');
}

// ---------------------------------------------------------------------------
// Stream translation
// ---------------------------------------------------------------------------

function anthropicUsage(usage, { webSearchRequests = 0 } = {}) {
  const count = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);
  const input = count(usage?.input_tokens);
  const cached = count(usage?.input_tokens_details?.cached_tokens);
  const result = {
    // Anthropic input_tokens excludes cache reads; OpenAI's includes them.
    input_tokens: Math.max(0, input - cached),
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
    output_tokens: count(usage?.output_tokens),
  };
  const reasoning = usage?.output_tokens_details?.reasoning_tokens;
  if (reasoning !== undefined && reasoning !== null) result.output_tokens_details = { reasoning_tokens: count(reasoning) };
  if (webSearchRequests > 0) result.server_tool_use = { web_search_requests: webSearchRequests };
  return result;
}

function serverToolUseId(id) {
  return `srvtoolu_${String(id || crypto.randomUUID()).replace(/[^A-Za-z0-9_]/g, '_')}`;
}

function webSearchBlocks(item) {
  const action = item?.action && typeof item.action === 'object' ? item.action : {};
  const input = { ...action };
  delete input.sources;
  const sources = Array.isArray(action.sources) ? action.sources : [];
  const id = serverToolUseId(item?.id);
  return [
    { type: 'server_tool_use', id, name: 'web_search', input },
    {
      type: 'web_search_tool_result',
      tool_use_id: id,
      content: sources
        .filter((source) => typeof source?.url === 'string' && source.url)
        .map((source) => ({ type: 'web_search_result', title: source.title || source.url, url: source.url })),
    },
  ];
}

function sseFrame(event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

// Codex Responses events -> Anthropic stream events, handed to `emit` as
// objects. `accountId` binds the thinking signatures it mints; another
// Responses backend passes its own `namespace` (reasoningSignatureNamespace)
// instead, and its own `label` and `messageIdPrefix` for messages and ids.
function createCodexEventTranslator(emit, model, { accountId, namespace, label = 'Codex', messageIdPrefix = 'msg_codex_' } = {}) {
  let started = false;
  let finished = false;
  let failure = null;
  let nextIndex = 0;
  let active = null;
  let sawToolUse = false;
  let webSearchRequests = 0;
  const reasoning = new Map();
  const signed = new Set();
  const tools = new Map();
  const textSeen = new Set();
  const itemOutputIndex = new Map();

  function outputIndexOf(event) {
    if (Number.isInteger(event?.output_index)) return event.output_index;
    if (typeof event?.item_id === 'string' && itemOutputIndex.has(event.item_id)) return itemOutputIndex.get(event.item_id);
    return 0;
  }

  function start(response) {
    if (started) return;
    started = true;
    emit({
      type: 'message_start',
      message: {
        id: nonEmpty(response?.id) || `${messageIdPrefix}${crypto.randomUUID()}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  function signatureFor(outputIndex) {
    return encodeReasoningSignature(reasoning.get(outputIndex), { accountId, namespace });
  }

  function closeActive() {
    if (!active) return;
    const block = active;
    active = null;
    if (block.kind === 'thinking') {
      const signature = signatureFor(block.outputIndex);
      if (signature) {
        signed.add(block.outputIndex);
        emit({ type: 'content_block_delta', index: block.index, delta: { type: 'signature_delta', signature } });
      }
    }
    if (block.kind === 'tool' && tools.has(block.outputIndex)) tools.get(block.outputIndex).closed = true;
    emit({ type: 'content_block_stop', index: block.index });
  }

  function openBlock(kind, outputIndex, contentBlock) {
    closeActive();
    start();
    active = { index: nextIndex, kind, outputIndex };
    nextIndex += 1;
    emit({ type: 'content_block_start', index: active.index, content_block: contentBlock });
    return active;
  }

  function isActive(kind, outputIndex) {
    return active?.kind === kind && active.outputIndex === outputIndex;
  }

  function captureReasoning(event) {
    const key = outputIndexOf(event);
    const item = event.item || {};
    const current = reasoning.get(key) || {};
    if (nonEmpty(item.id)) current.id = item.id;
    if (nonEmpty(item.encrypted_content)) current.encryptedContent = item.encrypted_content;
    reasoning.set(key, current);
  }

  function openTool(event, item) {
    const key = outputIndexOf(event);
    const block = openBlock('tool', key, { type: 'tool_use', id: String(item.call_id || item.id || ''), name: String(item.name || ''), input: {} });
    const tool = { index: block.index, argumentsSent: false, closed: false };
    tools.set(key, tool);
    sawToolUse = true;
    return tool;
  }

  function sendArguments(tool, json) {
    if (!tool || tool.closed || typeof json !== 'string' || !json) return;
    tool.argumentsSent = true;
    emit({ type: 'content_block_delta', index: tool.index, delta: { type: 'input_json_delta', partial_json: json } });
  }

  function textDelta(event) {
    const delta = typeof event.delta === 'string' ? event.delta : '';
    if (!delta) return;
    const key = outputIndexOf(event);
    if (!isActive('text', key)) openBlock('text', key, { type: 'text', text: '' });
    textSeen.add(key);
    emit({ type: 'content_block_delta', index: active.index, delta: { type: 'text_delta', text: delta } });
  }

  function itemAdded(event) {
    const item = event.item || {};
    if (nonEmpty(item.id)) itemOutputIndex.set(item.id, outputIndexOf(event));
    if (item.type === 'reasoning') captureReasoning(event);
    else if (item.type === 'function_call') openTool(event, item);
  }

  function itemDone(event) {
    const item = event.item || {};
    const key = outputIndexOf(event);
    if (item.type === 'reasoning') {
      captureReasoning(event);
      if (isActive('thinking', key)) return closeActive();
      if (signed.has(key) || !signatureFor(key)) return;
      // No summary text streamed: still carry the reasoning so it replays.
      openBlock('thinking', key, { type: 'thinking', thinking: '', signature: '' });
      return closeActive();
    }
    if (item.type === 'message') {
      if (isActive('text', key)) return closeActive();
      if (textSeen.has(key)) return;
      const text = (Array.isArray(item.content) ? item.content : [])
        .map((part) => (part?.type === 'output_text' ? part.text : part?.type === 'refusal' ? part.refusal : ''))
        .filter((value) => typeof value === 'string')
        .join('');
      if (!text) return;
      textSeen.add(key);
      openBlock('text', key, { type: 'text', text: '' });
      emit({ type: 'content_block_delta', index: active.index, delta: { type: 'text_delta', text } });
      return closeActive();
    }
    if (item.type === 'function_call') {
      const tool = tools.get(key) || openTool(event, item);
      if (!tool.argumentsSent) sendArguments(tool, item.arguments);
      if (isActive('tool', key)) closeActive();
      return;
    }
    if (item.type === 'web_search_call') {
      webSearchRequests += 1;
      for (const block of webSearchBlocks(item)) {
        openBlock('web_search', key, block);
        closeActive();
      }
    }
  }

  function fail(next) {
    if (finished) return;
    closeActive();
    start();
    finished = true;
    failure = next;
    emit({ type: 'error', error: { type: next.type, message: next.message } });
  }

  function complete(event) {
    const response = event.response || {};
    const incomplete = event.type === 'response.incomplete' || response.status === 'incomplete';
    const reason = response.incomplete_details?.reason;
    let stopReason = sawToolUse ? 'tool_use' : 'end_turn';
    if (incomplete) {
      if (reason === 'max_output_tokens') stopReason = 'max_tokens';
      else if (reason === 'content_filter') stopReason = 'refusal';
      else {
        return fail({ status: 503, type: 'api_error', message: `model-gateway: ${label} returned an incomplete response (reason: ${reason || 'unknown'}).` });
      }
    }
    closeActive();
    start(response);
    finished = true;
    emit({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: anthropicUsage(response.usage, { webSearchRequests }) });
    emit({ type: 'message_stop' });
  }

  function handle(event) {
    switch (event.type) {
      case 'response.created':
      case 'response.in_progress':
        return start(event.response);
      case 'keepalive':
        start(event.response);
        return emit({ type: 'ping' });
      case 'response.output_item.added':
        return itemAdded(event);
      case 'response.reasoning_summary_part.added': {
        const key = outputIndexOf(event);
        if (isActive('thinking', key)) emit({ type: 'content_block_delta', index: active.index, delta: { type: 'thinking_delta', thinking: '\n\n' } });
        return undefined;
      }
      case 'response.reasoning_summary_text.delta': {
        const delta = typeof event.delta === 'string' ? event.delta : '';
        if (!delta) return undefined;
        const key = outputIndexOf(event);
        if (!isActive('thinking', key)) openBlock('thinking', key, { type: 'thinking', thinking: '', signature: '' });
        return emit({ type: 'content_block_delta', index: active.index, delta: { type: 'thinking_delta', thinking: delta } });
      }
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        return textDelta(event);
      case 'response.function_call_arguments.delta':
        return sendArguments(tools.get(outputIndexOf(event)), event.delta);
      case 'response.function_call_arguments.done': {
        const tool = tools.get(outputIndexOf(event));
        if (tool && !tool.argumentsSent) sendArguments(tool, event.arguments);
        return undefined;
      }
      case 'response.output_item.done':
        return itemDone(event);
      case 'response.completed':
      case 'response.done':
      case 'response.incomplete':
        return complete(event);
      default:
        if (isFailureEvent(event)) return fail(classifyCodexFailure(event, { label }));
        return undefined;
    }
  }

  return {
    event(event) {
      if (finished || !event || typeof event !== 'object') return;
      try {
        handle(event);
      } catch (error) {
        fail({ status: 500, type: 'api_error', message: `model-gateway: could not translate the ${label} stream: ${error?.message || error}` });
      }
    },
    end() {
      if (!finished) fail({ status: 502, type: 'api_error', message: `model-gateway: the ${label} stream ended before the response completed.` });
    },
    get finished() { return finished; },
    get failure() { return failure; },
  };
}

function createCodexSseTransformer(write, model, options = {}) {
  return createCodexEventTranslator((event) => write(sseFrame(event)), model, options);
}

// Folds Anthropic stream events into the one message a non-streaming request
// returns.
function createMessageAssembler() {
  let message = null;
  let error = null;
  const partialJson = new Map();
  return {
    event(event) {
      if (event.type === 'message_start') {
        message = { ...event.message, content: [] };
      } else if (event.type === 'content_block_start' && message) {
        message.content[event.index] = { ...event.content_block };
        if (event.content_block.type === 'tool_use') partialJson.set(event.index, '');
      } else if (event.type === 'content_block_delta' && message?.content[event.index]) {
        const block = message.content[event.index];
        const delta = event.delta;
        if (delta.type === 'text_delta') block.text = (block.text || '') + delta.text;
        else if (delta.type === 'thinking_delta') block.thinking = (block.thinking || '') + delta.thinking;
        else if (delta.type === 'signature_delta') block.signature = delta.signature;
        else if (delta.type === 'input_json_delta') partialJson.set(event.index, (partialJson.get(event.index) || '') + delta.partial_json);
      } else if (event.type === 'content_block_stop' && partialJson.has(event.index) && message?.content[event.index]) {
        const raw = partialJson.get(event.index);
        partialJson.delete(event.index);
        let input = {};
        if (raw) {
          try { input = JSON.parse(raw); } catch { input = {}; }
        }
        message.content[event.index].input = input;
      } else if (event.type === 'message_delta' && message) {
        message.stop_reason = event.delta?.stop_reason ?? null;
        message.stop_sequence = event.delta?.stop_sequence ?? null;
        message.usage = { ...message.usage, ...event.usage };
      } else if (event.type === 'error') {
        error = event.error;
      }
    },
    result() {
      return { message: message && { ...message, content: message.content.filter(Boolean) }, error };
    },
  };
}

function createSseParser(onEvent) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  function dispatch(frame) {
    const data = frame.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data || data === '[DONE]') return;
    let event;
    try { event = JSON.parse(data); } catch { return; }
    onEvent(event);
  }
  function drain(final) {
    for (;;) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match) break;
      const frame = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      dispatch(frame);
    }
    if (final && buffer.trim()) dispatch(buffer);
    if (final) buffer = '';
  }
  return {
    push(chunk) { buffer += decoder.write(chunk); drain(false); },
    end() { buffer += decoder.end(); drain(true); },
  };
}

// ---------------------------------------------------------------------------
// Transport and forwarding
// ---------------------------------------------------------------------------

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });

// The request worker drops pooled sockets after a sleep (SQ-239); it must
// include these agents, or the first Codex request after a wake can reuse a
// dead socket.
function upstreamAgents() {
  return [httpAgent, httpsAgent];
}

// Default upstream transport. Resolves { status, headers, body: Readable,
// abort() }. Tests inject their own with the same shape.
function httpTransport(url, { method = 'POST', headers = {}, body = '', timeoutMs = UPSTREAM_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const secure = target.protocol === 'https:';
    const payload = Buffer.from(body);
    const upstream = (secure ? https : http).request(target, {
      method,
      headers: { ...headers, 'content-length': payload.length },
      agent: secure ? httpsAgent : httpAgent,
    }, (response) => {
      resolve({ status: response.statusCode || 0, headers: response.headers, body: response, abort: () => upstream.destroy() });
    });
    upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('Codex upstream timed out')));
    upstream.on('error', reject);
    upstream.end(payload);
  });
}

function collectBody(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    stream.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_ERROR_BODY_BYTES) chunks.push(Buffer.from(chunk));
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function cachedDefaultEffort(account, model, homedir) {
  try {
    const base = resolveCodexModel(model).model;
    const entry = codexAuth.codexModelsFromCache({ codexHome: account?.codexHome, ...(homedir ? { homedir } : {}) })
      .find((candidate) => candidate.id === base);
    return entry?.defaultReasoningLevel || null;
  } catch {
    return null;
  }
}

function rateLimitMessage(failure) {
  const wait = failure.retryAfter && /^\d+$/.test(failure.retryAfter)
    ? ` It resets in about ${failure.retryAfter} seconds.`
    : failure.retryAfter ? ` Upstream sent Retry-After: ${failure.retryAfter}.` : ' Upstream sent no reset time.';
  return `model-gateway: Codex is rate limiting this account (HTTP 429 from OpenAI/Codex; this is the Codex plan's limit, not an Anthropic usage limit). Upstream said: "${failure.message}".${wait} A claude-* model does not use Codex.`;
}

// Forward one Anthropic Messages request to Codex with this tree's pinned
// account. Resolves once the client response is complete.
//
// options:
//   payload, model          parsed Messages body; Codex model id (may carry -fast/-ultrafast)
//   account                 pinned { codexHome, accountId, email } from readCodexAccount
//   sessionId               Claude Code session id: prompt_cache_key and session headers
//   request                 upstream transport (url, {method, headers, body}) -> {status, headers, body, abort}
//   advertisedModel         model name reported back to the client (default payload.model)
//   routeTelemetry, usageCapture   the request worker's observers, as forwardGrok takes them
//   endpoint                default CODEX_GATEWAY_CODEX_ENDPOINT, else the ChatGPT endpoint
//   accessToken, authRequest, now, homedir   token acquisition (codexAuth.codexAccessToken)
//   defaultEffort           effort when the request names none (default: the model's cached default)
//   overflowBody(message)   optional replacement for the 413 body
async function forwardCodex(req, res, options = {}) {
  const {
    payload,
    model,
    account,
    sessionId = null,
    request = httpTransport,
    advertisedModel = nonEmpty(payload?.model) || model,
    routeTelemetry = null,
    usageCapture = null,
    endpoint = codexEndpoint(),
    accessToken = codexAuth.codexAccessToken,
    authRequest,
    now,
    homedir,
    defaultEffort,
    overflowBody = null,
  } = options;
  const streamed = payload?.stream === true;
  let telemetryDone = false;
  let clientClosed = false;
  let currentUpstream = null;

  // Every outcome calls finishTelemetry once. Where the gateway ends the
  // response itself it calls it before res.end(), so the request worker's
  // route-log entry (SQ-514) is written before the client sees the end.
  const finishTelemetry = (status, label) => {
    if (telemetryDone) return;
    telemetryDone = true;
    routeTelemetry?.finish(status, label);
  };
  const writeJson = (status, body, headers = {}, label = undefined) => {
    if (clientClosed) return finishTelemetry(499, 'client_closed');
    const buffer = Buffer.from(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': buffer.length, ...headers });
    finishTelemetry(status, label);
    res.end(buffer);
    return undefined;
  };
  const writeError = (status, type, message, headers = {}) => (
    writeJson(status, JSON.stringify({ type: 'error', error: { type, message } }), headers, type)
  );
  const respondFailure = (failure, upstreamHeaders) => {
    usageCapture?.setResponse(failure.status, upstreamHeaders);
    if (failure.contextOverflow) {
      const custom = typeof overflowBody === 'function' ? overflowBody(failure.message) : null;
      const body = typeof custom === 'string' && custom
        ? custom
        : JSON.stringify({ type: 'error', error: { type: 'request_too_large', message: `prompt is too long: the input exceeds this Codex model's context window; compact and retry. (Codex: ${failure.message})` } });
      return writeJson(413, body, {}, 'request_too_large');
    }
    if (failure.status === 429) {
      const headers = {
        ...(failure.retryAfter ? { 'retry-after': failure.retryAfter } : {}),
        ...(failure.usageLimit ? { 'x-should-retry': 'false' } : {}),
      };
      return writeError(429, 'rate_limit_error', rateLimitMessage(failure), headers);
    }
    if (failure.status === 401) {
      const who = account?.email || account?.accountId || 'the pinned account';
      return writeError(401, 'authentication_error', `model-gateway: Codex rejected the access token for ${who} (${failure.message}). Log in again with the Codex CLI for ${account?.codexHome || 'the pinned Codex home'}.`);
    }
    return writeError(failure.status, failure.type, `model-gateway: Codex upstream failed: ${failure.message}`);
  };

  if (typeof res.once === 'function') {
    res.once('close', () => {
      if (res.writableFinished) return;
      clientClosed = true;
      try { currentUpstream?.abort?.(); } catch {}
      currentUpstream?.body?.destroy?.();
    });
  }

  let body;
  try {
    body = translateRequest(payload, model, {
      sessionId,
      accountId: account?.accountId,
      defaultEffort: defaultEffort !== undefined ? defaultEffort : cachedDefaultEffort(account, model, homedir),
    });
  } catch (error) {
    if (error instanceof CodexRequestError) return writeError(error.status, error.type, error.message);
    throw error;
  }

  let credentials;
  try {
    credentials = await accessToken({
      account,
      ...(authRequest ? { request: authRequest } : {}),
      ...(now !== undefined ? { now } : {}),
      ...(homedir ? { homedir } : {}),
    });
  } catch (error) {
    return writeError(401, 'authentication_error', `model-gateway: ${error?.message || 'the Codex login is unavailable.'}`);
  }

  const headers = codexHeaders({ accessToken: credentials.accessToken, accountId: credentials.accountId, sessionId, lite: isLiteBody(body) });

  const attempt = (requestBody, allowRetry) => new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    Promise.resolve()
      .then(() => request(endpoint, { method: 'POST', headers, body: JSON.stringify(requestBody), timeoutMs: UPSTREAM_TIMEOUT_MS }))
      .then((response) => {
        currentUpstream = response;
        if (clientClosed) {
          try { response.abort?.(); } catch {}
          response.body?.destroy?.();
          finishTelemetry(499, 'client_closed');
          return done();
        }
        const status = response.status;
        if (status < 200 || status >= 300) {
          return collectBody(response.body).then((buffer) => {
            let parsed = null;
            try { parsed = JSON.parse(buffer.toString()); } catch {}
            const failure = classifyCodexFailure(parsed || { message: buffer.toString().trim() || `HTTP ${status}` }, { status, headers: response.headers });
            if (allowRetry && failure.code === 'invalid_encrypted_content') return done({ retry: true });
            respondFailure(failure, response.headers);
            return done();
          }, () => {
            writeError(502, 'api_error', `model-gateway: the Codex upstream response failed (HTTP ${status}).`);
            done();
          });
        }

        const pending = [];
        let committed = false;
        let stopped = false;
        const assembler = streamed ? null : createMessageAssembler();
        const translator = createCodexEventTranslator((event) => {
          if (streamed) {
            usageCapture?.observeEvent(event);
            if (!clientClosed) res.write(sseFrame(event));
          } else {
            assembler.event(event);
          }
        }, advertisedModel, { accountId: credentials.accountId });

        const commit = () => {
          committed = true;
          usageCapture?.setResponse(200, response.headers);
          if (streamed && !clientClosed) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          for (const event of pending.splice(0)) translator.event(event);
        };
        const stopUpstream = () => {
          stopped = true;
          try { response.abort?.(); } catch {}
          response.body?.destroy?.();
        };
        const finish = () => {
          if (settled) return;
          if (clientClosed) {
            finishTelemetry(499, 'client_closed');
            return done();
          }
          if (!committed) {
            writeError(502, 'api_error', 'model-gateway: the Codex stream ended before any output.');
            return done();
          }
          translator.end();
          if (streamed) {
            finishTelemetry(200, translator.failure ? translator.failure.type : undefined);
            res.end();
            return done();
          }
          const { message, error } = assembler.result();
          if (error || !message) {
            const failed = translator.failure || { status: 502, type: 'api_error', message: 'model-gateway: the Codex response was empty.' };
            writeError(failed.status, failed.type, error?.message || failed.message);
            return done();
          }
          const translated = Buffer.from(JSON.stringify(message));
          usageCapture?.observeJson(translated);
          writeJson(200, translated);
          return done();
        };

        const parser = createSseParser((event) => {
          if (stopped || settled) return;
          if (committed) return translator.event(event);
          if (isFailureEvent(event)) {
            const failure = classifyCodexFailure(event, { headers: response.headers });
            stopUpstream();
            if (allowRetry && failure.code === 'invalid_encrypted_content') return done({ retry: true });
            respondFailure(failure, response.headers);
            return done();
          }
          pending.push(event);
          if (isOutputEvent(event) || isTerminalEvent(event)) commit();
          return undefined;
        });
        response.body.on('data', (chunk) => {
          if (streamed) usageCapture?.noteResponseBytes(chunk.length);
          parser.push(chunk);
        });
        response.body.on('end', () => {
          parser.end();
          finish();
        });
        response.body.on('error', finish);
        response.body.on('close', finish);
        return undefined;
      })
      .catch((error) => {
        if (settled) return;
        writeError(502, 'api_error', `model-gateway: the Codex upstream request failed: ${error?.message || error}`);
        done();
      });
  });

  let requestBody = body;
  let retried = false;
  for (;;) {
    const allowRetry = !retried && requestBody.input.some((item) => item.type === 'reasoning');
    const outcome = await attempt(requestBody, allowRetry);
    if (!outcome?.retry) return;
    // Codex could not verify one of this account's own reasoning blobs (every
    // foreign or untagged one was dropped in translateRequest). Replay the turn
    // without any reasoning items: the retry body is the first body minus
    // material, never plus, so it cannot carry anything the first did not.
    retried = true;
    requestBody = { ...requestBody, input: requestBody.input.filter((item) => item.type !== 'reasoning') };
  }
}

// ---------------------------------------------------------------------------
// count_tokens
// ---------------------------------------------------------------------------

// Codex has no count_tokens endpoint, and a Codex request must never reach
// Anthropic, so the request worker answers /v1/messages/count_tokens for a Codex
// model locally with this estimate. It is tokenizer-free and errs HIGH, because
// Claude Code compacts on it and an underestimate overflows the window instead:
// one token per COUNT_TOKENS_BYTES_PER_TOKEN UTF-8 bytes of the JSON the request
// carries (system, messages, tools, tool_choice), against the ~4 characters per
// token of typical English and code, with JSON quoting and escapes inflating
// the byte count further. An image is not counted by its base64 text (a 1 MB
// screenshot would read as ~350k tokens) but as COUNT_TOKENS_PER_IMAGE, above
// the ~1,600 tokens a full-size image costs on Anthropic's own models.
const COUNT_TOKENS_BYTES_PER_TOKEN = 3;
const COUNT_TOKENS_PER_IMAGE = 2000;

function estimateInputTokens(payload) {
  let images = 0;
  const counted = {
    system: payload?.system ?? null,
    messages: Array.isArray(payload?.messages) ? payload.messages : [],
    tools: Array.isArray(payload?.tools) ? payload.tools : [],
    tool_choice: payload?.tool_choice ?? null,
  };
  const text = JSON.stringify(counted, (key, value) => {
    if (value && typeof value === 'object' && value.type === 'image') {
      images += 1;
      return { type: 'image' };
    }
    return value;
  });
  return Math.ceil(Buffer.byteLength(text) / COUNT_TOKENS_BYTES_PER_TOKEN) + images * COUNT_TOKENS_PER_IMAGE;
}

module.exports = {
  COUNT_TOKENS_BYTES_PER_TOKEN,
  COUNT_TOKENS_PER_IMAGE,
  estimateInputTokens,
  CODEX_ENDPOINT,
  CODEX_ENDPOINT_ENV,
  PROXY_SIGNATURE_PREFIX,
  SIGNATURE_PREFIX,
  ULTRAFAST_MODELS,
  CodexRequestError,
  anthropicUsage,
  classifyCodexFailure,
  codexEndpoint,
  codexHeaders,
  createCodexEventTranslator,
  createCodexSseTransformer,
  createMessageAssembler,
  createSseParser,
  decodeReasoningSignature,
  encodeReasoningSignature,
  forwardCodex,
  resolveCodexModel,
  translateRequest,
  upstreamAgents,
  // Shared with lib/copilot-backend.js (US-11): the Responses translation
  // parameterized by signature namespace, and the stream plumbing around it.
  imageUrl,
  isFailureEvent,
  isOutputEvent,
  isTerminalEvent,
  reasoningSignatureNamespace,
  sseFrame,
  systemText,
  translateResponsesRequest,
};
