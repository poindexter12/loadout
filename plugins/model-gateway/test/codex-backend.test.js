'use strict';

// lib/codex-backend.js: Anthropic Messages -> Codex Responses (Lite) request
// translation, the Responses SSE -> Anthropic stream translation, and
// forwardCodex's HTTP mapping. Fixtures under fixtures/codex/sq477 are the
// SQ-477 claude-code-proxy captures (auth already redacted, fake account) plus
// the Anthropic bodies that produced them. No test touches the network or the
// live gateway ports: upstreams are injected or bound to an ephemeral port.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const codex = require('../lib/codex-backend.js');

const FIXTURES = path.join(__dirname, 'fixtures', 'codex');
const SQ477 = path.join(FIXTURES, 'sq477');
const DRIVER = JSON.parse(fs.readFileSync(path.join(SQ477, 'anthropic-requests.json'), 'utf8'));
const PINNED = { accountId: 'acct-work-1111', email: 'worker@example.test' };
const OTHER = { accountId: 'acct-personal-2222', email: 'personal@example.test' };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

function readFixture(name) {
  return fs.readFileSync(path.join(SQ477, name), 'utf8');
}

function readCapture(name) {
  return JSON.parse(readFixture(name));
}

function upstreamEvents(text) {
  const events = [];
  const parser = codex.createSseParser((event) => events.push(event));
  parser.push(Buffer.from(text));
  parser.end();
  return events;
}

function anthropicFrames(text) {
  return text.split('\n\n').filter(Boolean).map((frame) => {
    const lines = frame.split('\n');
    const name = lines.find((line) => line.startsWith('event: ')).slice(7);
    const event = JSON.parse(lines.find((line) => line.startsWith('data: ')).slice(6));
    assert.equal(name, event.type, 'SSE event name matches the data type');
    return event;
  });
}

function translateStream(text, accountId = PINNED.accountId, model = 'claude-gpt-6-astra') {
  const events = [];
  const translator = codex.createCodexEventTranslator((event) => events.push(event), model, { accountId });
  for (const event of upstreamEvents(text)) translator.event(event);
  translator.end();
  return events;
}

function chunked(text, size = 7) {
  const buffer = Buffer.from(text);
  const chunks = [];
  for (let offset = 0; offset < buffer.length; offset += size) chunks.push(buffer.subarray(offset, offset + size));
  return chunks;
}

// Unsigned JWT-shaped tokens: codex-auth only decodes payloads.
function jwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(payload)}.sig`;
}

function sandbox(t, { identity = PINNED, cache = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-backend-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homedir = path.join(root, 'home');
  const codexHome = path.join(root, 'accounts', 'work-codex');
  fs.mkdirSync(path.join(homedir, '.codex'), { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  const claim = { chatgpt_account_id: identity.accountId };
  const accessToken = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, 'https://api.openai.com/auth': claim });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt({ email: identity.email, 'https://api.openai.com/auth': claim }),
      access_token: accessToken,
      refresh_token: 'rt-1',
      account_id: identity.accountId,
    },
    last_refresh: '2026-12-14T00:00:00Z',
  }));
  if (cache) fs.copyFileSync(path.join(FIXTURES, 'models_cache.json'), path.join(codexHome, 'models_cache.json'));
  return { homedir, codexHome, accessToken, account: { codexHome, ...PINNED } };
}

function fakeResponse() {
  const res = new EventEmitter();
  res.calls = [];
  res.chunks = [];
  res.statusCode = null;
  res.headers = null;
  res.writableFinished = false;
  res.writeHead = (status, headers) => {
    res.calls.push(['writeHead', status]);
    res.statusCode = status;
    res.headers = headers;
    return res;
  };
  res.write = (chunk) => {
    res.calls.push(['write']);
    res.chunks.push(String(chunk));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.chunks.push(String(chunk));
    res.calls.push(['end']);
    res.writableFinished = true;
    return res;
  };
  res.text = () => res.chunks.join('');
  res.json = () => JSON.parse(res.text());
  return res;
}

function fakeUpstream(...responses) {
  const calls = [];
  const request = async (url, options) => {
    const next = responses[Math.min(calls.length, responses.length - 1)];
    calls.push({ url, headers: options.headers, body: JSON.parse(options.body) });
    return {
      status: next.status ?? 200,
      headers: next.headers ?? { 'content-type': 'text/event-stream' },
      body: Readable.from(chunked(next.body ?? '')),
      abort() {},
    };
  };
  return { calls, request };
}

function forward(t, payload, upstream, extra = {}) {
  const box = sandbox(t, extra.sandbox);
  const res = fakeResponse();
  const options = {
    payload,
    model: extra.model || 'gpt-6-astra',
    account: extra.account === undefined ? box.account : extra.account,
    sessionId: 'session-1',
    request: upstream.request,
    advertisedModel: 'claude-gpt-6-astra',
    homedir: box.homedir,
    defaultEffort: null,
    ...extra.options,
  };
  return codex.forwardCodex(null, res, options).then(() => ({ res, box }));
}

// The SQ-477 captures were taken through claude-code-proxy, so their replayed
// thinking carries the proxy's untagged ccp:codex:v1 signature. The direct
// backend drops untagged material (US-9 account separation); in a direct-mode
// session the previous turn's signature is one this gateway minted for the
// same account. Re-mint them that way, so the captured bodies still pin the
// replay byte for byte.
function remintProxySignatures(payload, accountId) {
  return JSON.parse(JSON.stringify(payload), (key, value) => {
    if (key !== 'signature' || typeof value !== 'string' || !value.startsWith(codex.PROXY_SIGNATURE_PREFIX)) return value;
    const rest = value.slice(codex.PROXY_SIGNATURE_PREFIX.length);
    const separator = rest.indexOf(':');
    const id = Buffer.from(rest.slice(0, separator), 'base64url').toString('utf8');
    return codex.encodeReasoningSignature({ id, encryptedContent: rest.slice(separator + 1) }, { accountId });
  });
}

const SIMPLE = {
  model: 'claude-gpt-6-astra',
  stream: true,
  system: [{ type: 'text', text: 'You are terse.' }],
  output_config: { effort: 'low' },
  messages: [{ role: 'user', content: 'Reply with the single word pong.' }],
};

// ---------------------------------------------------------------------------
// Request translation against the captures
// ---------------------------------------------------------------------------

for (const [label, entry] of Object.entries(DRIVER.requests)) {
  test(`translateRequest reproduces the captured ${label} body byte for byte (${entry.capture})`, () => {
    const capture = readCapture(entry.capture);
    const payload = remintProxySignatures(entry.payload, DRIVER.accountId);
    const body = codex.translateRequest(payload, entry.model, { sessionId: DRIVER.sessionId, accountId: DRIVER.accountId });
    assert.equal(JSON.stringify(body), JSON.stringify(capture.body));
  });
}

test('sends the contract headers: the captured set minus the remote-compaction beta flag', () => {
  const capture = readCapture('02-normal.json');
  const headers = codex.codexHeaders({ accessToken: 'tok', accountId: 'acct-capture-fake', sessionId: 'sq477-capture-session', lite: true });
  const expected = { ...capture.headers, authorization: 'Bearer tok' };
  delete expected.host;
  delete expected['content-length'];
  delete expected['x-codex-beta-features'];
  assert.deepEqual(headers, expected);
  assert.equal('x-openai-internal-codex-responses-lite' in codex.codexHeaders({ accessToken: 'tok', accountId: 'a', sessionId: 's', lite: false }), false);
});

test('-ultrafast is refused with 400 for a model outside the allowlist and accepted on it', () => {
  assert.throws(() => codex.translateRequest(SIMPLE, 'gpt-6-sol-ultrafast'), (error) => {
    assert.ok(error instanceof codex.CodexRequestError);
    assert.equal(error.status, 400);
    assert.equal(error.type, 'invalid_request_error');
    assert.match(error.message, /gpt-6-sol does not offer the ultrafast service tier/);
    return true;
  });
  assert.throws(() => codex.translateRequest(SIMPLE, 'gpt-6.3-astra-ultrafast'), codex.CodexRequestError);
  const allowed = codex.translateRequest(SIMPLE, 'gpt-6.1-sol-ultrafast');
  assert.equal(allowed.model, 'gpt-6.1-sol');
  assert.equal(allowed.service_tier, 'ultrafast');
  const fast = codex.translateRequest(SIMPLE, 'gpt-6-sol-fast');
  assert.equal(fast.model, 'gpt-6-sol');
  assert.equal(fast.service_tier, 'priority');
});

test('forwardCodex refuses a disallowed -ultrafast with 400 before reading the login or calling Codex', async (t) => {
  const upstream = fakeUpstream({ body: readFixture('stream-reasoning-text-tool.sse') });
  let tokenReads = 0;
  const { res } = await forward(t, SIMPLE, upstream, {
    model: 'gpt-6-sol-ultrafast',
    options: { accessToken: async () => { tokenReads += 1; return { accessToken: 'x', accountId: PINNED.accountId }; } },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.type, 'invalid_request_error');
  assert.equal(tokenReads, 0);
  assert.equal(upstream.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Reasoning signatures
// ---------------------------------------------------------------------------

test('drops claude-code-proxy ccp:codex:v1 signatures: they name no account, so they are never replayed', () => {
  // US-9 account separation: the proxy minted these under its own login for
  // whichever tree it served, so no tree's pinned account vouches for them.
  assert.equal(codex.decodeReasoningSignature('ccp:codex:v1:cnNfY2FwXzg:ENC_CAP_8', { accountId: PINNED.accountId }), null);
  const body = codex.translateRequest(DRIVER.requests['tool-turn-2'].payload, 'gpt-6-astra', { accountId: PINNED.accountId });
  assert.equal(body.input.some((item) => item.type === 'reasoning'), false);
  assert.equal(JSON.stringify(body).includes('ENC_CAP_8'), false, 'proxy-era ciphertext never reaches the endpoint');
  assert.deepEqual(body.input.map((item) => item.type).slice(-2), ['function_call', 'function_call_output'], 'the rest of the turn is kept');

  const own = codex.translateRequest(remintProxySignatures(DRIVER.requests['tool-turn-2'].payload, PINNED.accountId), 'gpt-6-astra', { accountId: PINNED.accountId });
  assert.deepEqual(own.input.map((item) => item.type).slice(-3), ['reasoning', 'function_call', 'function_call_output'], 'this account\'s own reasoning is replayed before its function_call');
  assert.deepEqual(own.input.at(-3), { type: 'reasoning', id: 'rs_cap_8', summary: [], encrypted_content: 'ENC_CAP_8' });
});

test('the ultrafast allowlist is runtime.js CODEX_ULTRAFAST_MODELS, the one list the catalog uses too', () => {
  const runtime = require('../lib/runtime.js');
  assert.equal(codex.ULTRAFAST_MODELS, runtime.CODEX_ULTRAFAST_MODELS, 'the same array, not a copy that can drift');
  for (const id of runtime.CODEX_ULTRAFAST_MODELS) {
    assert.ok(runtime.codexTierVariants(id).includes(`${id}-ultrafast`));
    assert.equal(codex.translateRequest(SIMPLE, `${id}-ultrafast`).service_tier, 'ultrafast');
  }
});

test('drops thinking blocks whose signature is foreign, unknown, or malformed', () => {
  const foreignAccount = codex.encodeReasoningSignature({ id: 'rs_other', encryptedContent: 'ENC_OTHER' }, { accountId: OTHER.accountId });
  const signatures = [
    'EqQBCkgIBRABGAIiQKr0anthropicNativeSignature',
    foreignAccount,
    'ccp:codex:v1:not-base64',
    'ccp:codex:v1:!!!:ENC',
    'ccp:codex:v1:cnNfY2FwXzg=:ENC',
    'ccp:codex:v1:cnNfY2FwXzg:',
    `ccp:codex:v1:cnNfY2FwXzg:${'A'.repeat(8 * 1024 * 1024 + 1)}`,
    'mgw:codex:v1:cnNfY2FwXzg:ENC',
    undefined,
  ];
  const payload = {
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          ...signatures.map((signature) => ({ type: 'thinking', thinking: 'secret', signature })),
          { type: 'redacted_thinking', data: 'opaque' },
          { type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: 'x' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
    ],
  };
  const body = codex.translateRequest(payload, 'gpt-6-astra', { accountId: PINNED.accountId });
  assert.equal(body.input.some((item) => item.type === 'reasoning'), false);
  assert.deepEqual(body.input.map((item) => item.type), ['message', 'function_call', 'function_call_output']);
  assert.equal(JSON.stringify(body).includes('ENC_OTHER'), false, 'another account\'s reasoning never reaches this account');
});

test('a signature this gateway mints replays for the same account only', () => {
  const events = translateStream(readFixture('stream-reasoning-text-tool.sse'));
  const signature = events.find((event) => event.delta?.type === 'signature_delta').delta.signature;
  assert.ok(signature.startsWith(codex.SIGNATURE_PREFIX));
  const followUp = (accountId) => codex.translateRequest({
    messages: [
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'summary', signature }, { type: 'tool_use', id: 'call_fixture_1', name: 'get_weather', input: { city: 'Paris' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_fixture_1', content: 'Sunny' }] },
    ],
  }, 'gpt-6-astra', { accountId });
  assert.deepEqual(followUp(PINNED.accountId).input[1], {
    type: 'reasoning', id: 'rs_fixture_1', summary: [], encrypted_content: 'gAAAAABfixtureEncryptedReasoning==',
  });
  assert.equal(followUp(OTHER.accountId).input.some((item) => item.type === 'reasoning'), false);
});

// ---------------------------------------------------------------------------
// Other request details
// ---------------------------------------------------------------------------

test('translates base64 and URL images, and images inside tool results', () => {
  const body = codex.translateRequest({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
          { type: 'image', source: { type: 'url', url: 'https://img.example/cat.png' } },
        ],
      },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'screenshot', input: {} }] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'captured' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] },
          { type: 'tool_result', tool_use_id: 'call_2', is_error: true, content: [{ type: 'image', source: { type: 'url', url: 'https://img.example/x.png' } }] },
        ],
      },
    ],
  }, 'gpt-6-astra');
  assert.deepEqual(body.input, [
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'What is this?' },
        { type: 'input_image', image_url: `data:image/png;base64,${PNG}` },
        { type: 'input_image', image_url: 'https://img.example/cat.png' },
      ],
    },
    { type: 'function_call', call_id: 'call_1', name: 'screenshot', arguments: '{}' },
    {
      type: 'function_call_output',
      call_id: 'call_1',
      output: [{ type: 'input_text', text: 'captured' }, { type: 'input_image', image_url: `data:image/png;base64,${PNG}` }],
    },
    { type: 'function_call_output', call_id: 'call_2', output: '[tool execution error]\n[image omitted: url]' },
  ]);
});

test('drops the per-request billing header from the developer message', () => {
  const body = codex.translateRequest({
    system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=9; cch=abc' }, { type: 'text', text: 'Rule one.' }, { type: 'text', text: 'Rule two.' }],
    messages: [{ role: 'user', content: 'hi' }],
  }, 'gpt-6-astra');
  assert.deepEqual(body.input[0], { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Rule one.\n\nRule two.' }] });
});

test('maps the thinking budget to an effort and falls back to the model default', () => {
  const effort = (payload, defaultEffort) => codex.translateRequest({ messages: [{ role: 'user', content: 'x' }], ...payload }, 'gpt-6-astra', { defaultEffort }).reasoning;
  assert.equal(effort({ thinking: { type: 'enabled', budget_tokens: 4000 } }).effort, 'low');
  assert.equal(effort({ thinking: { type: 'enabled', budget_tokens: 10000 } }).effort, 'medium');
  assert.equal(effort({ thinking: { type: 'enabled', budget_tokens: 31999 } }).effort, 'high');
  assert.equal(effort({ thinking: { type: 'enabled', budget_tokens: 64000 } }).effort, 'xhigh');
  assert.equal(effort({ output_config: { effort: 'max' }, thinking: { type: 'enabled', budget_tokens: 2000 } }).effort, 'max', 'an explicit effort wins');
  assert.equal(effort({}, 'medium').effort, 'medium');
  assert.deepEqual(effort({}, null), { context: 'all_turns' });
});

test('forwardCodex takes the effort default from this account\'s models_cache.json', async (t) => {
  const upstream = fakeUpstream({ body: readFixture('stream-reasoning-text-tool.sse') });
  const { messages, system } = SIMPLE;
  await forward(t, { stream: true, system, messages }, upstream, { model: 'gpt-6.3-astra', sandbox: { cache: true }, options: { defaultEffort: undefined } });
  assert.deepEqual(upstream.calls[0].body.reasoning, { effort: 'medium', summary: 'auto', context: 'all_turns' });
  assert.deepEqual(upstream.calls[0].body.include, ['reasoning.encrypted_content']);
});

test('hosted web search runs on the full lane with a full-lane model', () => {
  const body = codex.translateRequest({
    system: 'Search when needed.',
    messages: [{ role: 'user', content: 'weather in paris' }],
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8, allowed_domains: ['weather.example'] }],
    tool_choice: { type: 'tool', name: 'web_search' },
    output_config: { effort: 'low' },
  }, 'gpt-6-luna', { sessionId: 's1' });
  assert.deepEqual(body, {
    model: 'gpt-6-sol',
    instructions: 'Search when needed.',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'weather in paris' }] }],
    tools: [{ type: 'web_search', external_web_access: true, search_content_types: ['text', 'image'], filters: { allowed_domains: ['weather.example'] } }],
    tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'web_search' }] },
    store: false,
    stream: true,
    parallel_tool_calls: true,
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: 's1',
    text: { verbosity: 'low' },
    reasoning: { effort: 'low', summary: 'auto' },
  });
});

// ---------------------------------------------------------------------------
// Stream translation
// ---------------------------------------------------------------------------

test('translates a Codex stream into the exact Anthropic event sequence', () => {
  const signature = codex.encodeReasoningSignature({ id: 'rs_fixture_1', encryptedContent: 'gAAAAABfixtureEncryptedReasoning==' }, { accountId: PINNED.accountId });
  assert.deepEqual(translateStream(readFixture('stream-reasoning-text-tool.sse')), [
    {
      type: 'message_start',
      message: { id: 'resp_fixture_1', type: 'message', role: 'assistant', model: 'claude-gpt-6-astra', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '**Checking the weather**' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '\n\n' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'I should call the tool.' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Checking ' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Paris.' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call_fixture_1', name: 'get_weather', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"city":' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"Paris"}' } },
    { type: 'content_block_stop', index: 2 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { input_tokens: 54, cache_creation_input_tokens: 0, cache_read_input_tokens: 10873, output_tokens: 57, output_tokens_details: { reasoning_tokens: 31 } },
    },
    { type: 'message_stop' },
  ]);
  assert.deepEqual(codex.decodeReasoningSignature(signature, { accountId: PINNED.accountId }), { id: 'rs_fixture_1', encryptedContent: 'gAAAAABfixtureEncryptedReasoning==', source: 'gateway' });
});

test('a reasoning item with no summary still yields a signed thinking block', () => {
  const stream = [
    { type: 'response.created', response: { id: 'resp_2' } },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_2', type: 'reasoning', summary: [] } },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_2', type: 'reasoning', summary: [], encrypted_content: 'ENC_2' } },
    { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_2', type: 'message', content: [] } },
    { type: 'response.output_item.done', output_index: 1, item: { id: 'msg_2', type: 'message', content: [{ type: 'output_text', text: 'pong' }] } },
    { type: 'response.completed', response: { id: 'resp_2', usage: { input_tokens: 10, output_tokens: 2 } } },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  const events = translateStream(stream);
  assert.deepEqual(events.slice(1, 4).map((event) => event.content_block?.type || event.delta?.type || event.type), ['thinking', 'signature_delta', 'content_block_stop']);
  assert.deepEqual(events.slice(4, 7).map((event) => event.content_block?.type || event.delta?.text || event.type), ['text', 'pong', 'content_block_stop']);
  assert.equal(events.at(-2).delta.stop_reason, 'end_turn');
});

test('streams Codex web search calls as server tool blocks and counts them', () => {
  const events = translateStream(readFixture('stream-web-search.sse'), PINNED.accountId, 'claude-gpt-6-luna');
  const starts = events.filter((event) => event.type === 'content_block_start').map((event) => event.content_block);
  assert.deepEqual(starts, [
    { type: 'server_tool_use', id: 'srvtoolu_ws_fixture_1', name: 'web_search', input: { type: 'search', query: 'paris weather' } },
    {
      type: 'web_search_tool_result',
      tool_use_id: 'srvtoolu_ws_fixture_1',
      content: [
        { type: 'web_search_result', title: 'Paris forecast', url: 'https://weather.example/paris' },
        { type: 'web_search_result', title: 'https://news.example/paris', url: 'https://news.example/paris' },
      ],
    },
    { type: 'text', text: '' },
  ]);
  assert.deepEqual(events.at(-2).usage.server_tool_use, { web_search_requests: 1 });
});

test('maps incomplete responses and early stream ends honestly', () => {
  const frames = (...events) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  const text = { type: 'response.output_text.delta', output_index: 0, delta: 'partial' };
  const maxTokens = translateStream(frames({ type: 'response.created', response: { id: 'r' } }, text,
    { type: 'response.incomplete', response: { id: 'r', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }));
  assert.equal(maxTokens.at(-2).delta.stop_reason, 'max_tokens');
  const cutOff = translateStream(frames({ type: 'response.created', response: { id: 'r' } }, text));
  assert.equal(cutOff.at(-1).type, 'error');
  assert.equal(cutOff.some((event) => event.type === 'message_stop'), false, 'a truncated stream is never reported as a clean stop');
  const failed = translateStream(frames({ type: 'response.created', response: { id: 'r' } }, text,
    { type: 'response.failed', response: { status: 'failed', error: { code: 'server_is_overloaded', message: 'busy' } } }));
  assert.deepEqual(failed.at(-1), { type: 'error', error: { type: 'overloaded_error', message: 'busy' } });
});

// ---------------------------------------------------------------------------
// forwardCodex: HTTP mapping
// ---------------------------------------------------------------------------

test('forwardCodex streams the translation with the pinned account to CODEX_GATEWAY_CODEX_ENDPOINT', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const chunk of chunked(readFixture('stream-reasoning-text-tool.sse'), 64)) res.write(chunk);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const previous = process.env.CODEX_GATEWAY_CODEX_ENDPOINT;
  process.env.CODEX_GATEWAY_CODEX_ENDPOINT = `http://127.0.0.1:${server.address().port}/backend-api/codex/responses`;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_GATEWAY_CODEX_ENDPOINT;
    else process.env.CODEX_GATEWAY_CODEX_ENDPOINT = previous;
  });

  const box = sandbox(t);
  const res = fakeResponse();
  await codex.forwardCodex(null, res, { payload: SIMPLE, model: 'gpt-6-astra', account: box.account, sessionId: 'session-1', homedir: box.homedir, defaultEffort: null });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/backend-api/codex/responses');
  const headers = seen[0].headers;
  assert.equal(headers.authorization, `Bearer ${box.accessToken}`);
  assert.equal(headers['chatgpt-account-id'], PINNED.accountId);
  assert.equal(headers.accept, 'text/event-stream');
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers.originator, 'codex_cli_rs');
  assert.equal(headers['user-agent'], 'codex_cli_rs');
  assert.equal(headers['openai-beta'], 'responses=experimental');
  assert.equal(headers['x-openai-internal-codex-responses-lite'], 'true');
  assert.equal(headers['session-id'], 'session-1');
  assert.equal(seen[0].body.prompt_cache_key, 'session-1');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream');
  const events = anthropicFrames(res.text());
  assert.deepEqual(events, translateStream(readFixture('stream-reasoning-text-tool.sse')));
  const [plainAgent] = codex.upstreamAgents();
  const pooled = [...Object.keys(plainAgent.sockets), ...Object.keys(plainAgent.freeSockets)];
  assert.ok(pooled.some((key) => key.includes(`:${server.address().port}`)), 'the default transport pools through the agents the worker drops on wake');
});

test('forwardCodex answers a pre-output context overflow with 413 before writing any bytes', async (t) => {
  for (const body of [
    readFixture('stream-overflow.sse'),
    // claude-code-proxy's canned upstream (SQ-477 capture-server.js): no error event, only response.failed.
    `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_cap_12', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { id: 'resp_cap_12', status: 'failed', error: { code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' } } })}\n\n`,
  ]) {
    const upstream = fakeUpstream({ body });
    const { res } = await forward(t, SIMPLE, upstream);
    assert.deepEqual(res.calls[0], ['writeHead', 413], 'the status line is the first thing written');
    assert.equal(res.calls.filter(([call]) => call === 'write').length, 0, 'no SSE bytes precede the 413');
    const error = res.json();
    assert.equal(error.type, 'error');
    assert.equal(error.error.type, 'request_too_large');
    assert.match(error.error.message, /^prompt is too long/);
    assert.match(error.error.message, /exceeds the context window/);
  }
});

test('forwardCodex maps HTTP 429 to rate_limit_error with the upstream retry-after', async (t) => {
  const plain = fakeUpstream({ status: 429, headers: { 'content-type': 'application/json', 'retry-after': '7' }, body: JSON.stringify({ error: { type: 'rate_limit_exceeded', code: 'rate_limit_exceeded', message: 'Rate limit reached' } }) });
  const first = (await forward(t, SIMPLE, plain)).res;
  assert.equal(first.statusCode, 429);
  assert.equal(first.headers['retry-after'], '7');
  assert.equal('x-should-retry' in first.headers, false);
  assert.equal(first.json().error.type, 'rate_limit_error');
  assert.match(first.json().error.message, /not an Anthropic usage limit/);
  assert.match(first.json().error.message, /Rate limit reached/);

  const usageLimit = fakeUpstream({
    status: 429,
    headers: { 'content-type': 'application/json', 'x-codex-primary-reset-after-seconds': '1800', 'x-codex-secondary-reset-after-seconds': '400000' },
    body: JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', resets_in_seconds: 1800 } }),
  });
  const second = (await forward(t, SIMPLE, usageLimit)).res;
  assert.equal(second.statusCode, 429);
  assert.equal(second.headers['retry-after'], '1800');
  assert.equal(second.headers['x-should-retry'], 'false', 'a spent usage window does not reopen on a client backoff');

  const headerOnly = fakeUpstream({ status: 429, headers: { 'x-codex-primary-reset-after-seconds': '120' }, body: JSON.stringify({ detail: 'Too Many Requests' }) });
  const third = (await forward(t, SIMPLE, headerOnly)).res;
  assert.equal(third.statusCode, 429);
  assert.equal(third.headers['retry-after'], '120');

  const inStream = fakeUpstream({
    headers: { 'content-type': 'text/event-stream', 'x-codex-primary-reset-after-seconds': '600' },
    body: `data: ${JSON.stringify({ type: 'response.created', response: { id: 'r' } })}\n\n`
      + `data: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { type: 'usage_limit_reached', message: 'limit' } } })}\n\n`,
  });
  const fourth = (await forward(t, SIMPLE, inStream)).res;
  assert.deepEqual(fourth.calls[0], ['writeHead', 429]);
  assert.equal(fourth.headers['retry-after'], '600');
});

test('forwardCodex retries once without reasoning when Codex cannot verify a replayed blob', async (t) => {
  const upstream = fakeUpstream(
    { status: 400, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_encrypted_content', message: 'The encrypted content could not be verified.' } }) },
    { body: readFixture('stream-reasoning-text-tool.sse') },
  );
  const { res } = await forward(t, remintProxySignatures(DRIVER.requests['tool-turn-2'].payload, PINNED.accountId), upstream);
  assert.equal(upstream.calls.length, 2);
  assert.equal(upstream.calls[0].body.input.some((item) => item.type === 'reasoning'), true);
  assert.equal(upstream.calls[1].body.input.some((item) => item.type === 'reasoning'), false);
  assert.deepEqual(upstream.calls[1].body.input.map((item) => item.type).slice(-2), ['function_call', 'function_call_output']);
  assert.equal(res.statusCode, 200);
  assert.equal(anthropicFrames(res.text()).at(-1).type, 'message_stop');

  const noReasoning = fakeUpstream({ status: 400, headers: {}, body: JSON.stringify({ error: { code: 'invalid_encrypted_content', message: 'bad' } }) });
  const { res: refused } = await forward(t, SIMPLE, noReasoning);
  assert.equal(noReasoning.calls.length, 1, 'nothing to strip, so no retry');
  assert.equal(refused.statusCode, 400);
});

test('a signature tagged with another account id never leaves the gateway, on the first attempt or the retry', async (t) => {
  // US-9 separation (SQ-489 requirement): a personal-account signature replayed
  // into a work-tree session is stripped before the first request, and the
  // invalid_encrypted_content retry only ever sends less than the first body.
  const foreign = codex.encodeReasoningSignature({ id: 'rs_personal', encryptedContent: 'ENC_PERSONAL_ACCOUNT' }, { accountId: OTHER.accountId });
  const own = codex.encodeReasoningSignature({ id: 'rs_work', encryptedContent: 'ENC_WORK_ACCOUNT' }, { accountId: PINNED.accountId });
  const legacy = 'ccp:codex:v1:cnNfbGVnYWN5:ENC_PROXY_ERA';
  const payload = {
    model: 'claude-gpt-6-astra',
    stream: true,
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'p', signature: foreign }, { type: 'thinking', thinking: 'l', signature: legacy }, { type: 'text', text: 'one' }] },
      { role: 'user', content: 'again' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'w', signature: own }, { type: 'text', text: 'two' }] },
      { role: 'user', content: 'and again' },
    ],
  };
  const upstream = fakeUpstream(
    { status: 400, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: { code: 'invalid_encrypted_content', message: 'bad' } }) },
    { body: readFixture('stream-reasoning-text-tool.sse') },
  );
  const { res } = await forward(t, payload, upstream);
  assert.equal(res.statusCode, 200);
  assert.equal(upstream.calls.length, 2, 'own reasoning was present, so one retry ran');
  for (const [index, call] of upstream.calls.entries()) {
    const sent = JSON.stringify(call.body);
    assert.equal(sent.includes('ENC_PERSONAL_ACCOUNT'), false, `attempt ${index + 1} carries no other-account ciphertext`);
    assert.equal(sent.includes('rs_personal'), false, `attempt ${index + 1} carries no other-account reasoning id`);
    assert.equal(sent.includes('ENC_PROXY_ERA'), false, `attempt ${index + 1} carries no untagged proxy-era ciphertext`);
  }
  assert.deepEqual(upstream.calls[0].body.input.filter((item) => item.type === 'reasoning').map((item) => item.id), ['rs_work']);
  assert.equal(upstream.calls[1].body.input.some((item) => item.type === 'reasoning'), false);
});

test('estimateInputTokens errs high from UTF-8 bytes and counts an image flat, not by its base64', () => {
  const text = 'x'.repeat(4000);
  const estimate = codex.estimateInputTokens({ system: 'You are terse.', messages: [{ role: 'user', content: text }] });
  assert.ok(estimate >= 4000 / codex.COUNT_TOKENS_BYTES_PER_TOKEN, 'at least one token per three bytes of text');
  assert.ok(estimate > 4000 / 4, 'above the ~4 characters per token of real text');
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(1024 * 1024) } };
  const withImage = codex.estimateInputTokens({ messages: [{ role: 'user', content: [image, { type: 'tool_result', tool_use_id: 'x', content: [image] }] }] });
  assert.ok(withImage >= 2 * codex.COUNT_TOKENS_PER_IMAGE, 'each image, nested ones included, counts the flat estimate');
  assert.ok(withImage < 2 * codex.COUNT_TOKENS_PER_IMAGE + 200, 'a 1 MB image is not counted as ~350k tokens of base64');
  const tools = codex.estimateInputTokens({ messages: [], tools: [{ name: 'lookup', description: 'd'.repeat(3000), input_schema: { type: 'object' } }] });
  assert.ok(tools >= 1000, 'tool definitions count');
});

test('forwardCodex assembles a non-streaming request into one message', async (t) => {
  const upstream = fakeUpstream({ body: readFixture('stream-reasoning-text-tool.sse') });
  const { res } = await forward(t, { ...SIMPLE, stream: false }, upstream);
  assert.equal(upstream.calls[0].body.stream, true, 'Codex is always asked to stream');
  assert.equal(res.statusCode, 200);
  const message = res.json();
  assert.equal(message.stop_reason, 'tool_use');
  assert.deepEqual(message.content.map((block) => block.type), ['thinking', 'text', 'tool_use']);
  assert.equal(message.content[0].thinking, '**Checking the weather**\n\nI should call the tool.');
  assert.ok(message.content[0].signature.startsWith(codex.SIGNATURE_PREFIX));
  assert.equal(message.content[1].text, 'Checking Paris.');
  assert.deepEqual(message.content[2], { type: 'tool_use', id: 'call_fixture_1', name: 'get_weather', input: { city: 'Paris' } });
  assert.equal(message.usage.cache_read_input_tokens, 10873);
  assert.equal(message.usage.input_tokens, 54);
});

test('forwardCodex refuses with 401 and never calls Codex when the tree has no usable pinned login', async (t) => {
  const unpinned = fakeUpstream({ body: readFixture('stream-reasoning-text-tool.sse') });
  const { res: noPin } = await forward(t, SIMPLE, unpinned, { account: null });
  assert.equal(noPin.statusCode, 401);
  assert.equal(noPin.json().error.type, 'authentication_error');
  assert.match(noPin.json().error.message, /codex-account set/);
  assert.equal(unpinned.calls.length, 0);

  const swapped = fakeUpstream({ body: readFixture('stream-reasoning-text-tool.sse') });
  const { res: mismatch } = await forward(t, SIMPLE, swapped, { sandbox: { identity: OTHER } });
  assert.equal(mismatch.statusCode, 401);
  assert.match(mismatch.json().error.message, /Refusing to use another account's login/);
  assert.equal(swapped.calls.length, 0);
});

test('forwardCodex reports a mid-stream failure as an SSE error, not a clean stop', async (t) => {
  const body = [
    { type: 'response.created', response: { id: 'r' } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'half' },
    { type: 'error', code: 'server_error', message: 'boom' },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  const { res } = await forward(t, SIMPLE, fakeUpstream({ body }));
  assert.equal(res.statusCode, 200);
  const events = anthropicFrames(res.text());
  assert.equal(events.at(-1).type, 'error');
  assert.equal(events.some((event) => event.type === 'message_stop'), false);
});
