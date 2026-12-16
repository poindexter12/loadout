'use strict';

// Copilot backend (US-11 contract section D). Anthropic Messages in, the tree's
// pinned GitHub Copilot seat out, over the wire format the model resolved to
// (lib/copilot-catalog.js resolveCopilotModel(...).endpoint):
//
//   messages   native passthrough to {apiBase}/v1/messages. The body is the
//              client's own with only `model` replaced by the upstream id, so
//              thinking blocks, tools and the stream flag survive; the client's
//              anthropic-version and anthropic-beta go along, and the response
//              (SSE or JSON) is piped back byte for byte.
//   responses  {apiBase}/responses through codex-backend's Anthropic->Responses
//              translation (translateResponsesRequest) and its Responses SSE ->
//              Anthropic translator. Reasoning replays as thinking blocks signed
//              mgw:copilot:v1:<login tag>:..., where the tag hashes the pinned
//              GitHub login. A signature from any other namespace (Codex's
//              mgw:codex:v1, Anthropic's own, another login's, untagged) drops
//              its thinking block, and Codex drops these in turn.
//   chat       {apiBase}/chat/completions through the Anthropic <-> Chat
//              Completions translation in this file. (grok-backend speaks
//              Responses, so it had no Chat translator to share.)
//
// Headers are copilot-auth's copilotHeaders. X-Initiator is `agent` once the
// conversation holds an assistant (or tool) message or a tool_result block,
// else `user`; copilot-vision-request is set when any image block is present.
// The client's own credentials (authorization, x-api-key) never leave.
//
// Errors. 401/403 drop the cached session and re-exchange once (the caller's
// refreshSession); a second refusal is authentication_error naming
// exchange_failed. 429 is rate_limit_error carrying the upstream error.code
// (user_global_rate_limited, user_weekly_rate_limited, rate_limited, plan
// suffix and all). A model the seat has not enabled is invalid_request_error
// telling the user to enable it in their Copilot settings. Upstream text is
// quoted only after the session bearer and anything token-shaped are redacted,
// so no bearer or token value is ever echoed to the client.

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const codex = require('./codex-backend.js');
const { CopilotAuthError, copilotHeaders } = require('./copilot-auth.js');
const { sanitizeToolSchemas } = require('./tool-schema.js');

const COPILOT_ENDPOINT_PATHS = Object.freeze({
  messages: '/v1/messages',
  responses: '/responses',
  chat: '/chat/completions',
});
// Recon SQ-502: the native /v1/messages proxy is called with its own intent and
// API version, unlike /chat/completions and /responses (copilotHeaders'
// defaults). Unverified against a real seat until SQ-510; kept here, in one
// place, so the live verification can correct them.
const MESSAGES_INTENT = 'messages-proxy';
const MESSAGES_API_VERSION = '2026-06-01';
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const LOGIN_COMMAND = 'model-gateway copilot-account login';
const MODELS_REFRESH_COMMAND = 'model-gateway copilot-models refresh';
const COPILOT_SETTINGS_URL = 'https://github.com/settings/copilot';
const RATE_LIMIT_CODES = Object.freeze(['user_global_rate_limited', 'user_weekly_rate_limited', 'rate_limited']);
// Codes Copilot answers for a model the seat may not use until it is enabled.
const POLICY_CODES = new Set(['model_not_supported', 'model_policy_disabled', 'model_disabled', 'policy_disabled', 'model_not_enabled']);
const POLICY_TEXT = /\bmodel\b[^.]{0,80}\b(?:is not enabled|has not been enabled|is disabled|disabled by|polic(?:y|ies))\b/i;
const CONTEXT_CODES = /context_length_exceeded|max_prompt_tokens|prompt_too_long|tokens_limit_reached/i;
const CONTEXT_TEXT = /prompt is too long|context (?:window|length)|prompt token count|maximum context|exceeds the (?:context|token) limit/i;
const UPSTREAM_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_ERROR_BODY_BYTES = 1024 * 1024;
const MAX_CAPTURED_JSON_BYTES = 8 * 1024 * 1024;
const MAX_QUOTED_CHARS = 500;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value) {
  return typeof value === 'string' && value ? value : null;
}

function headerValue(headers, name) {
  if (!isObject(headers)) return null;
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  const value = key === undefined ? undefined : headers[key];
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string' && item).join(',') || null;
  return nonEmpty(value);
}

// ---------------------------------------------------------------------------
// Redaction: nothing token-shaped reaches a client message.

function redactor(secrets = []) {
  const values = secrets.filter((secret) => typeof secret === 'string' && secret.length >= 8);
  return (text) => {
    let out = typeof text === 'string' ? text : '';
    for (const secret of values) out = out.split(secret).join('[redacted]');
    out = out
      // Copilot bearers read tid=...;exp=...;sku=...:<hmac>.
      .replace(/\btid=[^\s"'`]+/g, '[redacted]')
      .replace(/\b(?:gh[opsur]|github_pat)_[A-Za-z0-9_]+/g, '[redacted]')
      .replace(/\bBearer\s+[^\s"'`,]+/gi, 'Bearer [redacted]')
      .replace(/\s+/g, ' ')
      .trim();
    return out.length > MAX_QUOTED_CHARS ? `${out.slice(0, MAX_QUOTED_CHARS)}...` : out;
  };
}

// ---------------------------------------------------------------------------
// Request facts

function messageBlocks(message) {
  if (typeof message?.content === 'string') return [{ type: 'text', text: message.content }];
  return Array.isArray(message?.content) ? message.content : [];
}

// `agent` when the request continues a conversation the assistant or a tool
// has already spoken in, else `user`.
function copilotInitiator(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const continued = messages.some((message) => message?.role === 'assistant' || message?.role === 'tool'
    || messageBlocks(message).some((block) => block?.type === 'tool_result'));
  return continued ? 'agent' : 'user';
}

function hasImageBlock(payload) {
  const scan = (blocks) => blocks.some((block) => block?.type === 'image'
    || (block?.type === 'tool_result' && Array.isArray(block.content) && scan(block.content)));
  return (Array.isArray(payload?.messages) ? payload.messages : []).some((message) => scan(messageBlocks(message)));
}

// ---------------------------------------------------------------------------
// Failure classification

function upstreamFields(source) {
  const error = isObject(source?.error)
    ? source.error
    : isObject(source?.response?.error) ? source.response.error : {};
  return {
    code: nonEmpty(error.code) || nonEmpty(source?.code),
    message: nonEmpty(error.message) || nonEmpty(source?.message) || nonEmpty(source?.error) || null,
  };
}

function isRateLimitCode(code) {
  return typeof code === 'string' && RATE_LIMIT_CODES.some((known) => code === known || code.startsWith(`${known}:`));
}

// `source` is a parsed HTTP error body or an in-stream failure event; `status`
// the HTTP status when there is one. The message is already redacted.
function classifyCopilotFailure(source, { status: httpStatus = null, headers = {}, redact = redactor() } = {}) {
  const { code, message } = upstreamFields(source);
  const text = message || '';
  const contextOverflow = (code !== null && CONTEXT_CODES.test(code)) || CONTEXT_TEXT.test(text);
  const rateLimited = httpStatus === 429 || isRateLimitCode(code);
  const policy = !rateLimited && !contextOverflow && ((code !== null && POLICY_CODES.has(code)) || POLICY_TEXT.test(text));
  let status;
  if (contextOverflow) status = 413;
  else if (rateLimited) status = 429;
  else if (policy) status = 400;
  else if (Number.isInteger(httpStatus) && httpStatus >= 400) status = httpStatus;
  // A failure reported inside a 2xx stream with no classification is transient.
  else status = 503;
  const retryAfter = headerValue(headers, 'retry-after');
  return {
    status,
    httpStatus: Number.isInteger(httpStatus) ? httpStatus : null,
    code,
    message: redact(text) || null,
    contextOverflow,
    policy,
    retryAfter: status === 429 && retryAfter ? retryAfter.trim() : null,
  };
}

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

function policyDisabledRefusal({ upstreamId, githubLogin, code = null, policyState = null }) {
  const why = code ? ` (${code})` : policyState ? ` (policy ${policyState})` : '';
  return {
    status: 400,
    type: 'invalid_request_error',
    code,
    message: `model-gateway: ${upstreamId} is not enabled for the GitHub Copilot seat of ${githubLogin || 'the pinned login'}${why}. Enable it in your Copilot settings (${COPILOT_SETTINGS_URL}, or ask your organization's Copilot admin), then run \`${MODELS_REFRESH_COMMAND}\`. No Anthropic fallback was used.`,
  };
}

// A CopilotAuthError (or anything else that stopped getCopilotSession) as the
// Anthropic error a client sees. Only CopilotAuthError messages are quoted:
// copilot-auth guarantees they carry no token. Every refusal names the login
// command.
function copilotAuthRefusal(error) {
  const known = error instanceof CopilotAuthError;
  const code = known && typeof error.code === 'string' ? error.code : 'unavailable';
  const base = known && error.message ? error.message : 'The pinned GitHub Copilot login could not be used.';
  const guidance = base.includes(LOGIN_COMMAND) ? '' : ` Run \`${LOGIN_COMMAND}\` to sign in again.`;
  return {
    status: 401,
    type: 'authentication_error',
    code,
    message: `model-gateway: Copilot dispatch refused (${code}): ${base}${guidance} No Anthropic fallback was used.`,
  };
}

// ---------------------------------------------------------------------------
// Anthropic -> Chat Completions

function unsupportedText(block) {
  return `[unsupported content block omitted: ${typeof block?.type === 'string' ? block.type : 'unknown'}]`;
}

function chatImage(source) {
  const url = codex.imageUrl(source);
  return url ? { type: 'image_url', image_url: { url } } : null;
}

// A tool_result as Chat Completions `tool` content (text only) plus the images
// it carried, which travel in the user message that follows the tool messages.
function chatToolResult(block) {
  const content = block?.content;
  const parts = typeof content === 'string' ? [content] : Array.isArray(content) ? content : [];
  const texts = [];
  const images = [];
  for (const part of parts) {
    if (typeof part === 'string') texts.push(part);
    else if (part?.type === 'text') texts.push(typeof part.text === 'string' ? part.text : unsupportedText(part));
    else if (part?.type === 'image') {
      const image = chatImage(part.source);
      if (image) images.push(image);
      else texts.push('[image omitted: unsupported source]');
    } else if (part && typeof part === 'object') texts.push(unsupportedText(part));
  }
  if (block?.is_error === true) texts.unshift('[tool execution error]');
  if (images.length) texts.push(`[${images.length} image${images.length === 1 ? '' : 's'} from this tool result follow${images.length === 1 ? 's' : ''} in the next user message]`);
  return { text: texts.join('\n'), images };
}

function chatUserMessages(blocks) {
  const out = [];
  const toolImages = [];
  const parts = [];
  for (const block of blocks) {
    if (typeof block === 'string') {
      if (block) parts.push({ type: 'text', text: block });
    } else if (block?.type === 'text') {
      if (typeof block.text === 'string' && block.text) parts.push({ type: 'text', text: block.text });
    } else if (block?.type === 'image') {
      parts.push(chatImage(block.source) || { type: 'text', text: '[image omitted: unsupported source]' });
    } else if (block?.type === 'tool_result') {
      // Tool messages must follow the assistant's tool_calls directly.
      const { text, images } = chatToolResult(block);
      out.push({ role: 'tool', tool_call_id: String(block.tool_use_id ?? ''), content: text });
      toolImages.push(...images);
    } else if (block && typeof block === 'object') {
      parts.push({ type: 'text', text: unsupportedText(block) });
    }
  }
  const content = [...toolImages, ...parts];
  if (content.length) {
    out.push({
      role: 'user',
      content: content.every((part) => part.type === 'text') ? content.map((part) => part.text).join('\n\n') : content,
    });
  }
  return out;
}

function chatAssistantMessage(blocks) {
  const texts = [];
  const toolCalls = [];
  for (const block of blocks) {
    if (typeof block === 'string') {
      if (block) texts.push(block);
    } else if (block?.type === 'text') {
      if (typeof block.text === 'string' && block.text) texts.push(block.text);
    } else if (block?.type === 'tool_use') {
      toolCalls.push({
        id: String(block.id ?? ''),
        type: 'function',
        function: { name: String(block.name ?? ''), arguments: JSON.stringify(block.input ?? {}) },
      });
    }
    // thinking, redacted_thinking and server tool blocks have no Chat
    // Completions form and are dropped.
  }
  if (!texts.length && !toolCalls.length) return null;
  const message = { role: 'assistant', content: texts.length ? texts.join('\n\n') : null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return message;
}

function chatTools(tools) {
  if (!Array.isArray(tools)) return [];
  return sanitizeToolSchemas(tools).flatMap((tool) => {
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name) return [];
    // Anthropic-hosted and server tools (web_search_*, bash_*, ...) cannot run upstream.
    if (typeof tool.type === 'string' && tool.type !== 'custom') return [];
    const parameters = tool.input_schema && typeof tool.input_schema === 'object'
      ? tool.input_schema
      : { type: 'object', properties: {} };
    return [{
      type: 'function',
      function: {
        name: tool.name,
        ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
        parameters,
      },
    }];
  });
}

function chatToolChoice(choice) {
  const modes = { auto: 'auto', none: 'none', any: 'required', required: 'required' };
  if (typeof choice === 'string') return modes[choice];
  if (!isObject(choice)) return undefined;
  if (modes[choice.type]) return modes[choice.type];
  if (choice.type === 'tool' && typeof choice.name === 'string' && choice.name) {
    return { type: 'function', function: { name: choice.name } };
  }
  return undefined;
}

// Anthropic Messages payload -> Chat Completions body (always streamed; a
// non-streaming client gets the stream assembled into one message).
function translateChatRequest(payload, upstreamId, { maxOutput = null } = {}) {
  const messages = [];
  const system = codex.systemText(payload?.system);
  if (system) messages.push({ role: 'system', content: system });
  for (const message of Array.isArray(payload?.messages) ? payload.messages : []) {
    if (message?.role === 'assistant') {
      const translated = chatAssistantMessage(messageBlocks(message));
      if (translated) messages.push(translated);
    } else {
      messages.push(...chatUserMessages(messageBlocks(message)));
    }
  }
  const body = { model: upstreamId, messages };
  const tools = chatTools(payload?.tools);
  if (tools.length) {
    body.tools = tools;
    const choice = chatToolChoice(payload?.tool_choice);
    if (choice !== undefined) body.tool_choice = choice;
    if (payload?.tool_choice?.disable_parallel_tool_use === true) body.parallel_tool_calls = false;
  }
  const requested = Number(payload?.max_tokens);
  const cap = Number(maxOutput);
  if (Number.isFinite(requested) && requested > 0) {
    body.max_tokens = maxOutput != null && Number.isFinite(cap) && cap > 0 ? Math.min(requested, cap) : requested;
  }
  if (Number.isFinite(payload?.temperature)) body.temperature = payload.temperature;
  if (Number.isFinite(payload?.top_p)) body.top_p = payload.top_p;
  const stops = Array.isArray(payload?.stop_sequences) ? payload.stop_sequences.filter((value) => typeof value === 'string' && value) : [];
  if (stops.length) body.stop = stops.slice(0, 4);
  body.stream = true;
  body.stream_options = { include_usage: true };
  return body;
}

// ---------------------------------------------------------------------------
// Chat Completions stream -> Anthropic events

function chatStopReason(reason, sawTools) {
  if (reason === 'tool_calls' || reason === 'function_call') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter') return 'refusal';
  return sawTools ? 'tool_use' : 'end_turn';
}

function chatUsage(usage) {
  const count = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);
  const input = count(usage?.prompt_tokens);
  const cached = count(usage?.prompt_tokens_details?.cached_tokens);
  const result = {
    // Anthropic input_tokens excludes cache reads; OpenAI's includes them.
    input_tokens: Math.max(0, input - cached),
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
    output_tokens: count(usage?.completion_tokens),
  };
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens;
  if (reasoning !== undefined && reasoning !== null) result.output_tokens_details = { reasoning_tokens: count(reasoning) };
  return result;
}

function isChatFailure(chunk) {
  return isObject(chunk) && chunk.error !== undefined && chunk.error !== null;
}

function isChatOutput(chunk) {
  return Array.isArray(chunk?.choices) && chunk.choices.some((choice) => {
    const delta = choice?.delta || choice?.message || {};
    return Boolean((typeof delta.content === 'string' && delta.content)
      || (Array.isArray(delta.tool_calls) && delta.tool_calls.length)
      || nonEmpty(choice?.finish_reason));
  });
}

// Text streams live. Tool calls are accumulated by index and emitted whole,
// in index order, when the response completes: a Chat stream may interleave
// argument deltas of several calls, which Anthropic content blocks cannot.
function createChatEventTranslator(emit, model, { classify = (chunk) => classifyCopilotFailure(chunk) } = {}) {
  let started = false;
  let finished = false;
  let failure = null;
  let nextIndex = 0;
  let textIndex = null;
  let finishReason = null;
  let usage = null;
  const toolCalls = new Map();

  function start(chunk) {
    if (started) return;
    started = true;
    emit({
      type: 'message_start',
      message: {
        id: nonEmpty(chunk?.id) || `msg_copilot_${crypto.randomUUID()}`,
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

  function closeText() {
    if (textIndex === null) return;
    emit({ type: 'content_block_stop', index: textIndex });
    textIndex = null;
  }

  function text(delta, chunk) {
    start(chunk);
    if (textIndex === null) {
      textIndex = nextIndex;
      nextIndex += 1;
      emit({ type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } });
    }
    emit({ type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text: delta } });
  }

  function toolDelta(call, position) {
    const key = Number.isInteger(call?.index) ? call.index : position;
    const entry = toolCalls.get(key) || { id: '', name: '', args: '' };
    if (!entry.id && nonEmpty(call?.id)) entry.id = call.id;
    if (!entry.name && nonEmpty(call?.function?.name)) entry.name = call.function.name;
    if (typeof call?.function?.arguments === 'string') entry.args += call.function.arguments;
    toolCalls.set(key, entry);
  }

  function flushTools() {
    closeText();
    for (const key of [...toolCalls.keys()].sort((left, right) => left - right)) {
      const call = toolCalls.get(key);
      const index = nextIndex;
      nextIndex += 1;
      emit({
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: call.id || `toolu_copilot_${crypto.randomUUID().replace(/-/g, '')}`, name: call.name, input: {} },
      });
      if (call.args) emit({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: call.args } });
      emit({ type: 'content_block_stop', index });
    }
  }

  function fail(next) {
    if (finished) return;
    closeText();
    start();
    finished = true;
    failure = next;
    emit({ type: 'error', error: { type: next.type || errorTypeForStatus(next.status), message: next.message } });
  }

  function handle(chunk) {
    if (isChatFailure(chunk)) {
      const classified = classify(chunk);
      return fail({ ...classified, type: errorTypeForStatus(classified.status), message: `model-gateway: GitHub Copilot failed mid-stream${classified.code ? ` (${classified.code})` : ''}: ${classified.message || 'no detail'}` });
    }
    if (isObject(chunk.usage)) usage = chunk.usage;
    for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) {
      start(chunk);
      const delta = choice?.delta || choice?.message || {};
      if (typeof delta.content === 'string' && delta.content) text(delta.content, chunk);
      if (Array.isArray(delta.tool_calls)) delta.tool_calls.forEach(toolDelta);
      if (nonEmpty(choice?.finish_reason)) finishReason = choice.finish_reason;
    }
    return undefined;
  }

  return {
    event(chunk) {
      if (finished || !isObject(chunk)) return;
      try {
        handle(chunk);
      } catch (error) {
        fail({ status: 500, type: 'api_error', message: `model-gateway: could not translate the Copilot stream: ${error?.message || error}` });
      }
    },
    end() {
      if (finished) return;
      if (!finishReason) {
        fail({ status: 502, type: 'api_error', message: 'model-gateway: the Copilot stream ended before the response completed.' });
        return;
      }
      start();
      flushTools();
      finished = true;
      emit({ type: 'message_delta', delta: { stop_reason: chatStopReason(finishReason, toolCalls.size > 0), stop_sequence: null }, usage: chatUsage(usage) });
      emit({ type: 'message_stop' });
    },
    get finished() { return finished; },
    get failure() { return failure; },
  };
}

// ---------------------------------------------------------------------------
// Transport

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });

// The request worker drops these pooled sockets after a sleep (SQ-239).
function upstreamAgents() {
  return [httpAgent, httpsAgent];
}

// Default upstream transport. Resolves { status, headers, body: Readable,
// abort() }. Tests inject their own with the same shape.
function httpTransport(url, { method = 'POST', headers = {}, body = '', timeoutMs = UPSTREAM_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const secure = target.protocol === 'https:';
    if (!secure && target.protocol !== 'http:') {
      reject(new Error(`unsupported Copilot API protocol ${target.protocol}`));
      return;
    }
    const payload = Buffer.from(body);
    const upstream = (secure ? https : http).request(target, {
      method,
      headers: { ...headers, 'content-length': payload.length },
      agent: secure ? httpsAgent : httpAgent,
    }, (response) => {
      resolve({ status: response.statusCode || 0, headers: response.headers, body: response, abort: () => upstream.destroy() });
    });
    upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('Copilot upstream timed out')));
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

function usableSession(session) {
  return Boolean(session) && typeof session.bearer === 'string' && session.bearer
    && typeof session.apiBase === 'string' && session.apiBase;
}

// ---------------------------------------------------------------------------
// Forwarding

// Forward one Anthropic Messages request to the tree's Copilot seat. Resolves
// once the client response is complete.
//
//   anthropicRequest  parsed Messages body (its model is the gateway id)
//   res               the client response
//   resolved          resolveCopilotModel(...): {upstreamId, endpoint, maxOutput, ...}
//   session           getCopilotSession(...) ({bearer (non-enumerable), apiBase, githubLogin})
//   log(entry)        optional; entries name the login, never a token
//   refreshSession()  optional async: drop the cached session and re-exchange;
//                     without it a 401/403 is final
//   clientHeaders     the client's request headers; only anthropic-version and
//                     anthropic-beta are read (for the messages passthrough)
//   advertisedModel   model name reported back on translated responses
//   routeTelemetry, usageCapture   the request worker's observers
//   request           upstream transport (url, {method, headers, body}) -> {status, headers, body, abort}
async function forwardCopilot(options = {}) {
  const {
    anthropicRequest: payload,
    res,
    resolved,
    session: firstSession,
    log = null,
    refreshSession = null,
    clientHeaders = {},
    routeTelemetry = null,
    usageCapture = null,
    request = httpTransport,
  } = options;
  const endpoint = resolved?.endpoint;
  const upstreamId = resolved?.upstreamId;
  const advertisedModel = nonEmpty(options.advertisedModel) || nonEmpty(payload?.model) || upstreamId;
  const streamed = payload?.stream === true;
  let session = firstSession;
  let telemetryDone = false;
  let clientClosed = false;
  let currentUpstream = null;

  const quote = (text) => redactor([firstSession?.bearer, session?.bearer])(text);
  const note = (entry) => {
    if (typeof log !== 'function') return;
    try { log(Object.freeze({ ...entry, githubLogin: session?.githubLogin || null })); } catch {}
  };
  const finishTelemetry = (status, label) => {
    if (telemetryDone) return;
    telemetryDone = true;
    routeTelemetry?.finish(status, label);
  };
  const writeJson = (status, body, headers = {}, label = undefined) => {
    if (clientClosed) return finishTelemetry(499, 'client_closed');
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': buffer.length, ...headers });
    res.end(buffer);
    return finishTelemetry(status, label);
  };
  const writeError = (status, type, message, headers = {}, code = null) => (
    writeJson(status, JSON.stringify({ type: 'error', error: { type, message, ...(code ? { code } : {}) } }), headers, type)
  );
  const writeRefusal = (refusal) => writeError(refusal.status, refusal.type, refusal.message, {}, refusal.code);

  if (!Object.hasOwn(COPILOT_ENDPOINT_PATHS, endpoint || '') || !nonEmpty(upstreamId)) {
    return writeError(500, 'api_error', 'model-gateway: the Copilot model did not resolve to a usable endpoint; no Anthropic fallback was used.');
  }
  if (!usableSession(session)) return writeRefusal(copilotAuthRefusal(null));

  if (typeof res.once === 'function') {
    res.once('close', () => {
      if (res.writableFinished) return;
      clientClosed = true;
      try { currentUpstream?.abort?.(); } catch {}
      currentUpstream?.body?.destroy?.();
    });
  }

  const initiator = copilotInitiator(payload);
  const vision = hasImageBlock(payload);
  const login = () => session?.githubLogin || 'the pinned GitHub login';

  let namespace = null;
  let responsesBody = null;
  let fixedBody = null;
  try {
    if (endpoint === 'messages') {
      fixedBody = JSON.stringify({ ...payload, model: upstreamId });
    } else if (endpoint === 'responses') {
      namespace = codex.reasoningSignatureNamespace('copilot', session.githubLogin);
      responsesBody = codex.translateResponsesRequest(payload, upstreamId, { namespace });
      // `max` is an Anthropic effort; the Responses API's highest is xhigh.
      if (responsesBody.reasoning?.effort === 'max') responsesBody.reasoning = { ...responsesBody.reasoning, effort: 'xhigh' };
    } else {
      fixedBody = JSON.stringify(translateChatRequest(payload, upstreamId, { maxOutput: resolved.maxOutput ?? null }));
    }
  } catch (error) {
    if (error instanceof codex.CodexRequestError) return writeError(error.status, error.type, error.message);
    throw error;
  }

  const requestHeaders = (current) => {
    if (endpoint === 'messages') {
      const headers = copilotHeaders({ bearer: current.bearer, initiator, vision, intent: MESSAGES_INTENT });
      headers['x-github-api-version'] = MESSAGES_API_VERSION;
      headers['anthropic-version'] = headerValue(clientHeaders, 'anthropic-version') || DEFAULT_ANTHROPIC_VERSION;
      const beta = headerValue(clientHeaders, 'anthropic-beta');
      if (beta) headers['anthropic-beta'] = beta;
      headers.accept = streamed ? 'text/event-stream' : 'application/json';
      return headers;
    }
    const headers = copilotHeaders({ bearer: current.bearer, initiator, vision });
    headers.accept = 'text/event-stream';
    return headers;
  };

  const respondFailure = (failure, upstreamHeaders, { reexchanged }) => {
    usageCapture?.setResponse(failure.status, upstreamHeaders);
    const said = failure.message ? ` Upstream said: "${failure.message}".` : '';
    const codeNote = failure.code ? `, ${failure.code}` : '';
    if (failure.contextOverflow) {
      return writeError(413, 'request_too_large', `prompt is too long: the input exceeds ${upstreamId}'s context window on GitHub Copilot; compact and retry. (Copilot: ${failure.message || 'context length exceeded'})`, {}, failure.code);
    }
    if (failure.status === 429) {
      const weekly = typeof failure.code === 'string' && failure.code.startsWith('user_weekly_rate_limited');
      const headers = {
        ...(failure.retryAfter ? { 'retry-after': failure.retryAfter } : {}),
        // A weekly window does not reopen on a client backoff.
        ...(weekly ? { 'x-should-retry': 'false' } : {}),
      };
      const wait = failure.retryAfter ? ` Upstream sent Retry-After: ${failure.retryAfter}.` : ' Upstream sent no reset time.';
      return writeError(429, 'rate_limit_error', `model-gateway: GitHub Copilot is rate limiting ${login()} (HTTP 429${codeNote}; this is the Copilot plan's limit, not an Anthropic usage limit).${said}${wait} A claude-* model does not use Copilot.`, headers, failure.code || 'rate_limited');
    }
    if (failure.policy) return writeRefusal(policyDisabledRefusal({ upstreamId, githubLogin: login(), code: failure.code }));
    if (failure.status === 401 || failure.status === 403) {
      const again = reexchanged ? ' again, after the session was dropped and re-exchanged' : '';
      return writeError(401, 'authentication_error', `model-gateway: GitHub Copilot rejected the session for ${login()}${again} (HTTP ${failure.httpStatus || failure.status}${codeNote}; exchange_failed). Run \`${LOGIN_COMMAND}\` to sign in again as ${login()}. No Anthropic fallback was used.`, {}, 'exchange_failed');
    }
    return writeError(failure.status, errorTypeForStatus(failure.status), `model-gateway: GitHub Copilot upstream failed (HTTP ${failure.httpStatus || failure.status}${codeNote}).${said}`, {}, failure.code);
  };

  // Native /v1/messages: the bytes go back as they came.
  const passthrough = (response, done) => {
    const status = response.status;
    const contentType = headerValue(response.headers, 'content-type') || (streamed ? 'text/event-stream' : 'application/json');
    const sse = contentType.toLowerCase().includes('text/event-stream');
    usageCapture?.setResponse(status, response.headers);
    res.writeHead(status, { 'content-type': contentType, ...(sse ? { 'cache-control': 'no-cache' } : {}) });
    const parser = sse && usageCapture ? codex.createSseParser((event) => usageCapture.observeEvent(event)) : null;
    const captured = !sse && usageCapture ? [] : null;
    let capturedBytes = 0;
    let ended = false;
    response.body.on('data', (chunk) => {
      usageCapture?.noteResponseBytes(chunk.length);
      parser?.push(chunk);
      if (captured && capturedBytes + chunk.length <= MAX_CAPTURED_JSON_BYTES) {
        captured.push(Buffer.from(chunk));
        capturedBytes += chunk.length;
      }
      if (!clientClosed) res.write(chunk);
    });
    response.body.on('end', () => {
      ended = true;
      parser?.end();
      if (captured) usageCapture?.observeJson(Buffer.concat(captured));
      if (clientClosed) finishTelemetry(499, 'client_closed');
      else {
        res.end();
        finishTelemetry(status);
      }
      done();
    });
    const broken = () => {
      if (ended) return;
      ended = true;
      // A stream cut short must not read as a clean end.
      if (!clientClosed) res.destroy();
      finishTelemetry(clientClosed ? 499 : 502, clientClosed ? 'client_closed' : 'upstream_error');
      done();
    };
    response.body.on('error', broken);
    response.body.on('close', broken);
  };

  // /responses and /chat/completions: translated into Anthropic events. The
  // stream is held, unwritten, until its first output, so a failure reported
  // before any output still gets a real HTTP status.
  const translated = (response, done, flags) => {
    const pending = [];
    let committed = false;
    let stopped = false;
    let settled = false;
    const finishOnce = (value) => {
      if (settled) return;
      settled = true;
      done(value);
    };
    const assembler = streamed ? null : codex.createMessageAssembler();
    const emit = (event) => {
      const safe = event.type === 'error' && event.error ? { ...event, error: { ...event.error, message: quote(event.error.message) } } : event;
      if (streamed) {
        usageCapture?.observeEvent(safe);
        if (!clientClosed) res.write(codex.sseFrame(safe));
      } else {
        assembler.event(safe);
      }
    };
    const classify = (event) => classifyCopilotFailure(event, { headers: response.headers, redact: quote });
    const translator = endpoint === 'responses'
      ? codex.createCodexEventTranslator(emit, advertisedModel, { namespace, label: 'Copilot', messageIdPrefix: 'msg_copilot_' })
      : createChatEventTranslator(emit, advertisedModel, { classify });
    const isFailure = endpoint === 'responses' ? codex.isFailureEvent : isChatFailure;
    const isCommit = endpoint === 'responses'
      ? (event) => codex.isOutputEvent(event) || codex.isTerminalEvent(event)
      : isChatOutput;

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
        return finishOnce();
      }
      if (!committed) {
        writeError(502, 'api_error', 'model-gateway: the Copilot stream ended before any output.');
        return finishOnce();
      }
      translator.end();
      if (streamed) {
        res.end();
        finishTelemetry(200, translator.failure ? (translator.failure.type || errorTypeForStatus(translator.failure.status)) : undefined);
        return finishOnce();
      }
      const { message, error } = assembler.result();
      if (error || !message) {
        const failed = translator.failure || { status: 502, type: 'api_error', message: 'model-gateway: the Copilot response was empty.' };
        writeError(failed.status, failed.type || errorTypeForStatus(failed.status), error?.message || quote(failed.message));
        return finishOnce();
      }
      const body = Buffer.from(JSON.stringify(message));
      usageCapture?.observeJson(body);
      writeJson(200, body);
      return finishOnce();
    };

    const parser = codex.createSseParser((event) => {
      if (stopped || settled) return;
      if (committed) return translator.event(event);
      if (isFailure(event)) {
        const failure = classify(event);
        stopUpstream();
        if (failure.code === 'invalid_encrypted_content' && flags.allowReasoningRetry) return finishOnce({ retry: 'drop-reasoning' });
        respondFailure(failure, response.headers, flags);
        return finishOnce();
      }
      pending.push(event);
      if (isCommit(event)) commit();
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
  };

  const attempt = (current, body, flags) => new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    Promise.resolve()
      .then(() => request(`${current.apiBase}${COPILOT_ENDPOINT_PATHS[endpoint]}`, {
        method: 'POST',
        headers: requestHeaders(current),
        body,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
      }))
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
            const text = buffer.toString();
            let parsed = null;
            try { parsed = JSON.parse(text); } catch {}
            const failure = classifyCopilotFailure(parsed || { message: text.trim() || `HTTP ${status}` }, { status, headers: response.headers, redact: quote });
            if ((status === 401 || status === 403) && !failure.policy && flags.allowReexchange) return done({ retry: 'reexchange', status });
            if (failure.code === 'invalid_encrypted_content' && flags.allowReasoningRetry) return done({ retry: 'drop-reasoning' });
            respondFailure(failure, response.headers, flags);
            return done();
          }, () => {
            writeError(502, 'api_error', `model-gateway: the Copilot upstream response failed (HTTP ${status}).`);
            done();
          });
        }
        if (endpoint === 'messages') return passthrough(response, done);
        return translated(response, done, flags);
      })
      .catch((error) => {
        if (settled) return;
        if (res.headersSent) {
          res.destroy();
          finishTelemetry(502, 'upstream_error');
        } else {
          writeError(502, 'api_error', `model-gateway: the Copilot upstream request failed: ${quote(error?.message || String(error))}`);
        }
        done();
      });
  });

  let reexchanged = false;
  let reasoningRetried = false;
  for (;;) {
    if (clientClosed) return finishTelemetry(499, 'client_closed');
    const body = responsesBody ? JSON.stringify(responsesBody) : fixedBody;
    const flags = {
      reexchanged,
      allowReexchange: !reexchanged && typeof refreshSession === 'function',
      allowReasoningRetry: !reasoningRetried && Boolean(responsesBody?.input?.some((item) => item.type === 'reasoning')),
    };
    const outcome = await attempt(session, body, flags);
    if (!outcome?.retry) return undefined;
    if (outcome.retry === 'reexchange') {
      // The cached Copilot session was refused: drop it and exchange once more.
      reexchanged = true;
      note({ event: 'copilot.request.reexchange', status: outcome.status, endpoint });
      let fresh;
      try {
        fresh = await refreshSession();
      } catch (error) {
        return writeRefusal(copilotAuthRefusal(error));
      }
      if (!usableSession(fresh)) return writeRefusal(copilotAuthRefusal(null));
      session = fresh;
      continue;
    }
    // Copilot could not verify one of this login's own reasoning blobs (every
    // foreign one was dropped in translation): replay the turn without any
    // reasoning item, strictly less material than the first attempt carried.
    reasoningRetried = true;
    responsesBody = { ...responsesBody, input: responsesBody.input.filter((item) => item.type !== 'reasoning') };
  }
}

module.exports = {
  COPILOT_ENDPOINT_PATHS,
  COPILOT_SETTINGS_URL,
  DEFAULT_ANTHROPIC_VERSION,
  MESSAGES_API_VERSION,
  MESSAGES_INTENT,
  RATE_LIMIT_CODES,
  classifyCopilotFailure,
  copilotAuthRefusal,
  copilotInitiator,
  createChatEventTranslator,
  forwardCopilot,
  hasImageBlock,
  policyDisabledRefusal,
  translateChatRequest,
  upstreamAgents,
};
