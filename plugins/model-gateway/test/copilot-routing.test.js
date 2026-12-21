'use strict';

// SQ-507 (US-11 contract section D): the request worker's Copilot route. A
// spawned shim (supervisor + worker, ephemeral ports only) in a sandboxed home
// whose state dir holds a Copilot pin, a GitHub token and copilot-models.json,
// with every upstream it could reach replaced by a recording listen(0) stub:
// GitHub (/user and copilot_internal/v2/token) and the Copilot API, both named
// to the shim through CODEX_GATEWAY_COPILOT_TEST_HOSTS (loopback only), and
// Anthropic (CODEX_GATEWAY_ANTHROPIC_UPSTREAM), which must never be hit.
// Nothing here reaches github.com or githubcopilot.com, and no test reads a real
// ~/.iarx, ~/.poindexter or ~/.config/github-copilot. Every secret carries
// SENTINEL, so one substring check finds any of them in a client response.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { gatewayTestEnvironment, startGateway } = require('./support.js');
const codex = require('../lib/codex-backend.js');
const runtime = require('../lib/runtime.js');

const MARKER = 'SENTINEL';
const ALICE = Object.freeze({ login: 'alice-work', id: 1001, token: 'gho_SENTINELaliceGithubToken0001' });
const BOB = Object.freeze({ login: 'bob-personal', id: 2002, token: 'gho_SENTINELbobGithubToken0001' });
const RESPONSES_SSE = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex', 'sq477', 'stream-reasoning-text-tool.sse'), 'utf8');

// What copilot-models.json holds for each tree: one model per endpoint, and a
// policy-gated row that stays cached but never lists or routes.
const MODELS = Object.freeze([
  { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', vendor: 'Anthropic', endpoints: ['messages', 'chat'], contextWindow: 200000, maxOutput: 32000, tools: true, vision: true, policyState: 'enabled' },
  { id: 'gpt-5.2', name: 'GPT-5.2', vendor: 'OpenAI', endpoints: ['responses'], contextWindow: 400000, maxOutput: 128000, tools: true, vision: true, policyState: null },
  { id: 'gpt-4.1', name: 'GPT-4.1', vendor: 'Azure OpenAI', endpoints: ['chat'], contextWindow: 128000, maxOutput: 16384, tools: true, vision: true, policyState: null },
  // SQ-536: a listed 1M row, so an advertised id that carries the `[1m]`
  // picker marker is available to point a shortcut at.
  { id: 'claude-opus-4.9', name: 'Claude Opus 4.9', vendor: 'Anthropic', endpoints: ['messages'], contextWindow: 1000000, maxOutput: 64000, tools: true, vision: true, policyState: 'enabled' },
  { id: 'gemini-3-pro', name: 'Gemini 3 Pro', vendor: 'Google', endpoints: [], contextWindow: 1000000, maxOutput: 64000, tools: true, vision: true, policyState: 'disabled' },
]);

function bearerFor(login, n) {
  return `tid=SENTINEL-${login}-${n};exp=1;sku=monthly_subscriber;8kp=1:0123abcd`;
}

function copilotTag(login) {
  return crypto.createHash('sha256').update(`model-gateway copilot account\0${login}`).digest('hex').slice(0, 16);
}

function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

// This tree's Copilot state, as copilot-account login and copilot-models
// refresh would leave it.
function copilotTree(home, account, { pin = true, token = account.token, cacheLogin = account.login } = {}) {
  const state = path.join(home, '.claude', 'model-gateway');
  if (pin) {
    writePrivate(path.join(state, 'copilot-account.json'), {
      provider: 'copilot', host: 'github.com', githubLogin: account.login, githubUserId: account.id, pinnedAt: '2026-12-16T00:00:00.000Z',
    });
  }
  if (token) writePrivate(path.join(state, 'copilot', 'github-token.json'), { host: 'github.com', token });
  writePrivate(path.join(state, 'copilot-models.json'), { fetchedAt: Date.now(), githubLogin: cacheLogin, models: MODELS });
  return state;
}

function json(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

// A stub that records every request; `handler` can be swapped mid-test.
async function stub(t, handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      instance.handler(req, res, body);
    });
  });
  const instance = { calls, handler };
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  instance.url = `http://127.0.0.1:${server.address().port}`;
  return instance;
}

// A stand-in GitHub: /user answers for the accounts it knows, and every token
// exchange mints the next numbered Copilot bearer for that login.
async function startGithub(t, accounts = [ALICE, BOB]) {
  const minted = new Map();
  const github = await stub(t, (req, res) => {
    const token = String(req.headers.authorization || '').replace(/^token /, '');
    const account = accounts.find((candidate) => candidate.token === token);
    if (req.method === 'GET' && req.url === '/user') {
      return account ? json(res, 200, { login: account.login, id: account.id, name: 'Test User' }) : json(res, 401, { message: 'Bad credentials' });
    }
    if (req.method === 'GET' && req.url === '/copilot_internal/v2/token') {
      if (!account) return json(res, 401, { message: 'Bad credentials' });
      const n = (minted.get(account.login) || 0) + 1;
      minted.set(account.login, n);
      return json(res, 200, {
        token: bearerFor(account.login, n),
        expires_at: Math.floor(Date.now() / 1000) + 1800,
        refresh_in: 1500,
        endpoints: { api: 'https://api.individual.githubcopilot.com' },
        sku: 'monthly_subscriber',
      });
    }
    return json(res, 404, { message: 'Not Found' });
  });
  github.minted = minted;
  github.count = (url, token = null) => github.calls.filter((call) => call.url === url
    && (token === null || call.headers.authorization === `token ${token}`)).length;
  return github;
}

function sse(events, { named = true } = {}) {
  return events.map((event) => (named ? `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n` : `data: ${JSON.stringify(event)}\n\n`)).join('');
}

function anthropicSse(model) {
  return sse([
    { type: 'message_start', message: { id: 'msg_up_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'pondering' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'EqANTHROPICsignature==' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'native hello' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
}

function chatSse(chunks) {
  return `${sse(chunks, { named: false })}data: [DONE]\n\n`;
}

const CHAT_TEXT = chatSse([
  { id: 'chatcmpl_1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
  { id: 'chatcmpl_1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Hello ' } }] },
  { id: 'chatcmpl_1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'world' } }] },
  { id: 'chatcmpl_1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  { id: 'chatcmpl_1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 20, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 5 } } },
]);

const CHAT_TOOL = chatSse([
  { id: 'chatcmpl_2', choices: [{ index: 0, delta: { role: 'assistant', content: 'Checking.' } }] },
  { id: 'chatcmpl_2', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_chat_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] } }] },
  { id: 'chatcmpl_2', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }] },
  { id: 'chatcmpl_2', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] } }] },
  { id: 'chatcmpl_2', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  { id: 'chatcmpl_2', choices: [], usage: { prompt_tokens: 40, completion_tokens: 9 } },
]);

// The Copilot API stub's default: each endpoint answers its own stream shape.
function copilotDefault(req, res, body) {
  if (req.url === '/v1/messages') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end(anthropicSse(JSON.parse(body).model));
  }
  if (req.url === '/responses') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end(RESPONSES_SSE);
  }
  if (req.url === '/chat/completions') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end(CHAT_TEXT);
  }
  return json(res, 404, { error: { message: 'no such route', code: 'not_found' } });
}

// One spawned shim for `account`'s tree. `github` and `copilot` stubs can be
// shared between trees (the two-tree test); `tree` shapes the state files.
async function copilotGateway(t, { account = ALICE, github = null, copilot = null, tree = {} } = {}) {
  const githubStub = github || await startGithub(t);
  const copilotStub = copilot || await stub(t, copilotDefault);
  const anthropic = await stub(t, (req, res) => json(res, 200, { input_tokens: 999999 }));
  const environment = gatewayTestEnvironment(t, {}, {
    CODEX_GATEWAY_ANTHROPIC_UPSTREAM: anthropic.url,
    CODEX_GATEWAY_COPILOT_TEST_HOSTS: JSON.stringify({ github: githubStub.url, api: githubStub.url, copilotApi: copilotStub.url }),
  });
  const home = environment.HOME;
  const state = copilotTree(home, account, tree);
  const { port } = await startGateway(t, 'serve-shim', environment, { codexAccount: false });
  return { port, home, state, github: githubStub, copilot: copilotStub, anthropic };
}

function request(port, method, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pathname,
      headers: {
        ...(encoded ? { 'content-type': 'application/json', 'content-length': encoded.length } : {}),
        'x-claude-code-session-id': 'session-copilot-1',
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(encoded);
  });
}

function parseSse(text) {
  return text.split(/\r?\n\r?\n/).flatMap((frame) => {
    const data = frame.split(/\r?\n/).find((line) => line.startsWith('data:'));
    return data ? [JSON.parse(data.slice(5).trim())] : [];
  });
}

function assemble(text) {
  const assembler = codex.createMessageAssembler();
  for (const event of parseSse(text)) assembler.event(event);
  return assembler.result();
}

function routeLog(home) {
  try {
    return fs.readFileSync(path.join(home, 'request-routes.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

const WEATHER_TOOL = { name: 'get_weather', description: 'Weather for a city', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } };

test('the messages endpoint is a native passthrough: only the model changes, anthropic-beta and thinking survive, the stream comes back byte for byte', async (t) => {
  const gateway = await copilotGateway(t);
  const sent = {
    model: 'copilot-claude-sonnet-4.5',
    max_tokens: 4096,
    stream: true,
    thinking: { type: 'enabled', budget_tokens: 2048 },
    system: [{ type: 'text', text: 'Be brief.' }],
    tools: [WEATHER_TOOL],
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'p', signature: 'EqPRIORsignature==' }, { type: 'text', text: 'hello' }] },
      { role: 'user', content: [{ type: 'text', text: 'weather in Paris?' }] },
    ],
  };
  const response = await request(gateway.port, 'POST', '/v1/messages?beta=true', sent, {
    'anthropic-beta': 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
    'anthropic-version': '2023-06-01',
    authorization: 'Bearer sk-ant-oat01-SENTINELclientCredential',
    'x-api-key': 'sk-ant-api03-SENTINELclientKey',
  });

  assert.equal(response.status, 200, response.body);
  assert.match(response.headers['content-type'], /text\/event-stream/);
  assert.equal(response.body, anthropicSse('claude-sonnet-4.5'), 'the upstream stream is relayed byte for byte');
  assert.equal(gateway.copilot.calls.length, 1);
  const call = gateway.copilot.calls[0];
  assert.equal(call.url, '/v1/messages');
  assert.equal(call.body, JSON.stringify({ ...sent, model: 'claude-sonnet-4.5' }), 'only the model field differs from the client body');
  assert.equal(call.headers.authorization, `Bearer ${bearerFor(ALICE.login, 1)}`, 'the pinned login\'s Copilot bearer, never the client credential');
  assert.equal(call.headers['x-api-key'], undefined, 'the client\'s API key never leaves the gateway');
  assert.equal(call.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14');
  assert.equal(call.headers['anthropic-version'], '2023-06-01');
  assert.equal(call.headers['openai-intent'], 'messages-proxy');
  assert.equal(call.headers['x-interaction-type'], 'messages-proxy');
  assert.equal(call.headers['x-github-api-version'], '2026-06-01');
  assert.equal(call.headers['copilot-integration-id'], 'vscode-chat');
  assert.equal(call.headers['x-initiator'], 'agent', 'the conversation already holds an assistant turn');
  assert.equal(call.headers['copilot-vision-request'], undefined, 'no image, no vision header');
  assert.equal(gateway.anthropic.calls.length, 0, 'no Anthropic fallback');
  assert.equal(gateway.github.count('/user', ALICE.token), 1, 'the identity check ran with this tree\'s token');
  assert.equal(gateway.github.count('/copilot_internal/v2/token', ALICE.token), 1);
  const logged = routeLog(gateway.home).filter((entry) => entry.backend === 'copilot');
  assert.equal(logged.length, 1, JSON.stringify(routeLog(gateway.home)));
  assert.equal(logged[0].model, 'claude-sonnet-4.5');
  assert.equal(logged[0].path, '/v1/messages');
});

test('the shim lists only the pinned login\'s listable Copilot rows and answers count_tokens locally', async (t) => {
  const gateway = await copilotGateway(t);
  const models = JSON.parse((await request(gateway.port, 'GET', '/v1/models')).body).data.map((model) => model.id);
  assert.ok(models.includes('copilot-claude-sonnet-4.5'), `${models}`);
  // SQ-523: a 400k window is under the 1M client window [1m] would claim, so
  // the row is advertised without the suffix.
  assert.ok(models.includes('copilot-gpt-5.2'), `a cached 400k window gets no [1m] picker suffix: ${models}`);
  assert.equal(models.includes('copilot-gpt-5.2[1m]'), false, `${models}`);
  // SQ-521: gpt-4.1's 128k window is under the 200k client window Claude Code
  // gives an un-suffixed id, so it is cached but not advertised. Typed by hand
  // it still routes (every request below uses it).
  assert.equal(models.some((id) => id.startsWith('copilot-gpt-4.1')), false, `a row under the 200k client window is never advertised: ${models}`);
  assert.equal(models.some((id) => id.startsWith('copilot-gemini-3-pro')), false, 'a policy-gated row is never advertised');

  const counted = await request(gateway.port, 'POST', '/v1/messages/count_tokens', { model: 'copilot-gpt-4.1', messages: [{ role: 'user', content: 'count me' }] });
  assert.equal(counted.status, 200, counted.body);
  assert.ok(JSON.parse(counted.body).input_tokens > 0);
  assert.equal(gateway.copilot.calls.length, 0);
  assert.equal(gateway.anthropic.calls.length, 0, 'count_tokens for a Copilot model never reaches Anthropic');
  assert.equal(gateway.github.calls.length, 0, 'count_tokens needs no session');
});

test('the responses endpoint streams the translation, and thinking replays across turns only under this login\'s copilot namespace', async (t) => {
  const gateway = await copilotGateway(t);
  const first = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-5.2[1m]',
    max_tokens: 2048,
    stream: true,
    output_config: { effort: 'medium' },
    system: 'You are terse.',
    tools: [WEATHER_TOOL, { name: 'ExitPlanMode', input_schema: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: 'weather in Paris?' }],
  });
  assert.equal(first.status, 200, first.body);
  assert.match(first.headers['content-type'], /text\/event-stream/);
  const call = gateway.copilot.calls[0];
  assert.equal(call.url, '/responses');
  assert.equal(call.headers['x-initiator'], 'user', 'a fresh user turn');
  assert.equal(call.headers['openai-intent'], 'conversation-panel');
  const body = JSON.parse(call.body);
  assert.equal(body.model, 'gpt-5.2');
  assert.equal(body.instructions, 'You are terse.');
  assert.deepEqual(body.tools.map((tool) => tool.name), ['get_weather'], 'plan-mode tools are hidden from a non-Claude model');
  assert.equal(body.stream, true);
  assert.equal(body.store, false);
  assert.deepEqual(body.include, ['reasoning.encrypted_content']);
  assert.deepEqual(body.reasoning, { effort: 'medium', summary: 'auto' });
  for (const codexOnly of ['client_metadata', 'prompt_cache_key', 'service_tier']) assert.equal(codexOnly in body, false, `${codexOnly} is Codex-only`);
  assert.equal(body.input.some((item) => item.type === 'additional_tools'), false, 'no Codex Lite lane');

  const { message, error } = assemble(first.body);
  assert.equal(error, null);
  assert.equal(message.model, 'copilot-gpt-5.2[1m]');
  assert.equal(message.stop_reason, 'tool_use');
  assert.deepEqual(message.content.map((block) => block.type), ['thinking', 'text', 'tool_use']);
  const thinking = message.content[0];
  assert.ok(thinking.signature.startsWith(`mgw:copilot:v1:${copilotTag(ALICE.login)}:`), thinking.signature);
  assert.equal(codex.decodeReasoningSignature(thinking.signature, { accountId: 'acct-any' }), null, 'Codex never replays a Copilot signature');
  const toolUse = message.content[2];
  assert.equal(toolUse.name, 'get_weather');

  // Turn two: the tool result, with this turn's thinking plus thinking blocks
  // minted elsewhere that must not reach Copilot.
  const foreign = [
    codex.encodeReasoningSignature({ id: 'rs_codex', encryptedContent: 'ENC_CODEX_SENTINEL' }, { accountId: 'acct-work-1111' }),
    codex.encodeReasoningSignature({ id: 'rs_bob', encryptedContent: 'ENC_BOB_SENTINEL' }, { namespace: codex.reasoningSignatureNamespace('copilot', BOB.login) }),
    `ccp:codex:v1:${Buffer.from('rs_untagged').toString('base64url')}:ENC_UNTAGGED_SENTINEL`,
    'EqANTHROPICnativeSignatureENC_NATIVE_SENTINEL==',
  ];
  const second = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-5.2[1m]',
    max_tokens: 2048,
    stream: true,
    output_config: { effort: 'max' },
    tools: [WEATHER_TOOL],
    messages: [
      { role: 'user', content: 'weather in Paris?' },
      { role: 'assistant', content: [...foreign.map((signature) => ({ type: 'thinking', thinking: 'elsewhere', signature })), ...message.content] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: '18C and sunny' }] },
    ],
  });
  assert.equal(second.status, 200, second.body);
  const replay = gateway.copilot.calls[1];
  assert.equal(replay.headers['x-initiator'], 'agent', 'a tool-result continuation');
  for (const marker of ['ENC_CODEX', 'ENC_BOB', 'ENC_UNTAGGED', 'ENC_NATIVE']) {
    assert.equal(replay.body.includes(marker), false, `${marker} reasoning from another namespace never reaches Copilot`);
  }
  const input = JSON.parse(replay.body).input;
  const reasoning = input.filter((item) => item.type === 'reasoning');
  assert.equal(reasoning.length, 1);
  assert.equal(reasoning[0].id, 'rs_fixture_1');
  assert.match(reasoning[0].encrypted_content, /^gAAAAAB/);
  assert.deepEqual(input.map((item) => item.type), ['message', 'reasoning', 'message', 'function_call', 'function_call_output']);
  assert.equal(input[3].call_id, toolUse.id);
  assert.equal(input[4].output, '18C and sunny');
  assert.equal(JSON.parse(replay.body).reasoning.effort, 'xhigh', 'Anthropic\'s max effort is the Responses API\'s xhigh');
  assert.equal(gateway.anthropic.calls.length, 0);
});

test('the chat endpoint streams text, then round-trips a tool loop through tool_calls and tool messages', async (t) => {
  const gateway = await copilotGateway(t);
  const first = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1',
    max_tokens: 32000,
    stream: true,
    system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=1' }, { type: 'text', text: 'Be brief.' }],
    messages: [{ role: 'user', content: 'say hello' }],
  });
  assert.equal(first.status, 200, first.body);
  const call = gateway.copilot.calls[0];
  assert.equal(call.url, '/chat/completions');
  const body = JSON.parse(call.body);
  assert.equal(body.model, 'gpt-4.1');
  assert.equal(body.max_tokens, 16384, 'max_tokens is capped at the model\'s cached max output');
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.deepEqual(body.messages, [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'say hello' }]);
  const events = parseSse(first.body);
  assert.deepEqual(events.map((event) => event.type), [
    'message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop',
  ]);
  const { message } = assemble(first.body);
  assert.equal(message.content[0].text, 'Hello world');
  assert.equal(message.stop_reason, 'end_turn');
  assert.deepEqual(message.usage, { input_tokens: 15, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 5 });

  gateway.copilot.handler = (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(CHAT_TOOL);
  };
  const toolTurn = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1',
    max_tokens: 1024,
    stream: true,
    tools: [WEATHER_TOOL],
    tool_choice: { type: 'auto' },
    messages: [{ role: 'user', content: 'weather in Paris?' }],
  });
  assert.equal(toolTurn.status, 200, toolTurn.body);
  const asked = assemble(toolTurn.body).message;
  assert.equal(asked.stop_reason, 'tool_use');
  assert.deepEqual(asked.content.map((block) => block.type), ['text', 'tool_use']);
  assert.deepEqual(asked.content[1], { type: 'tool_use', id: 'call_chat_1', name: 'get_weather', input: { city: 'Paris' } });
  const toolBody = JSON.parse(gateway.copilot.calls[1].body);
  assert.deepEqual(toolBody.tools, [{ type: 'function', function: { name: 'get_weather', description: 'Weather for a city', parameters: WEATHER_TOOL.input_schema } }]);
  assert.equal(toolBody.tool_choice, 'auto');

  gateway.copilot.handler = copilotDefault;
  const answered = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1',
    max_tokens: 1024,
    stream: false,
    tools: [WEATHER_TOOL],
    messages: [
      { role: 'user', content: 'weather in Paris?' },
      { role: 'assistant', content: asked.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_chat_1', content: [{ type: 'text', text: '18C' }] }, { type: 'text', text: 'and tomorrow?' }] },
    ],
  });
  assert.equal(answered.status, 200, answered.body);
  assert.match(answered.headers['content-type'], /application\/json/);
  assert.equal(JSON.parse(answered.body).content[0].text, 'Hello world', 'a non-streaming client gets one assembled message');
  const loop = gateway.copilot.calls[2];
  assert.equal(loop.headers['x-initiator'], 'agent');
  assert.deepEqual(JSON.parse(loop.body).messages, [
    { role: 'user', content: 'weather in Paris?' },
    { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'call_chat_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] },
    { role: 'tool', tool_call_id: 'call_chat_1', content: '18C' },
    { role: 'user', content: 'and tomorrow?' },
  ]);
  assert.equal(gateway.anthropic.calls.length, 0);
});

test('an image block sets copilot-vision-request; a fresh user turn is X-Initiator user, a continuation agent', async (t) => {
  const gateway = await copilotGateway(t);
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } };
  const withImage = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, image] }],
  });
  assert.equal(withImage.status, 200, withImage.body);
  const first = gateway.copilot.calls[0];
  assert.equal(first.headers['copilot-vision-request'], 'true');
  assert.equal(first.headers['x-initiator'], 'user');
  assert.deepEqual(JSON.parse(first.body).messages[0].content, [
    { type: 'text', text: 'what is this?' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
  ]);

  const toolImage = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1',
    max_tokens: 64,
    stream: true,
    messages: [
      { role: 'user', content: 'screenshot it' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_shot', name: 'screenshot', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_shot', content: [image] }] },
    ],
  });
  assert.equal(toolImage.status, 200, toolImage.body);
  const second = gateway.copilot.calls[1];
  assert.equal(second.headers['copilot-vision-request'], 'true', 'an image inside a tool result counts');
  assert.equal(second.headers['x-initiator'], 'agent');

  const plain = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'no picture' }],
  });
  assert.equal(plain.status, 200, plain.body);
  assert.equal(gateway.copilot.calls[2].headers['copilot-vision-request'], undefined);
  assert.equal(gateway.copilot.calls[2].headers['x-initiator'], 'user');
});

test('a 401 drops the cached Copilot session and re-exchanges once; a second refusal names exchange_failed', async (t) => {
  const gateway = await copilotGateway(t);
  const stale = `Bearer ${bearerFor(ALICE.login, 1)}`;
  gateway.copilot.handler = (req, res, body) => {
    if (req.headers.authorization === stale) return json(res, 401, { error: { message: 'unauthorized: token expired', code: 'unauthorized' } });
    return copilotDefault(req, res, body);
  };
  const recovered = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(recovered.status, 200, recovered.body);
  assert.deepEqual(gateway.copilot.calls.map((call) => call.headers.authorization), [stale, `Bearer ${bearerFor(ALICE.login, 2)}`]);
  assert.equal(gateway.github.count('/copilot_internal/v2/token'), 2, 'exactly one re-exchange');
  assert.equal(gateway.github.count('/user'), 2, 'the identity is re-checked on the re-exchange');

  gateway.copilot.handler = (req, res) => json(res, 401, { error: { message: `unauthorized ${req.headers.authorization}`, code: 'unauthorized' } });
  const refused = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi again' }],
  });
  assert.equal(refused.status, 401, refused.body);
  const error = JSON.parse(refused.body).error;
  assert.equal(error.type, 'authentication_error');
  assert.equal(error.code, 'exchange_failed');
  assert.match(error.message, /exchange_failed/);
  assert.match(error.message, /model-gateway copilot-account login/);
  assert.match(error.message, /alice-work/);
  assert.equal(refused.body.includes(MARKER), false, 'no bearer or token is echoed');
  assert.equal(gateway.copilot.calls.length, 4, 'one retry per request, never a loop');
  assert.equal(gateway.github.count('/copilot_internal/v2/token'), 3);
  assert.equal(gateway.anthropic.calls.length, 0);
});

test('a 429 is rate_limit_error that keeps the upstream error.code and Retry-After, with nothing token-shaped echoed', async (t) => {
  const gateway = await copilotGateway(t);
  gateway.copilot.handler = (req, res) => json(res, 429, {
    error: { message: `Sorry, you've exceeded your rate limits (${req.headers.authorization}).`, code: 'user_weekly_rate_limited' },
  }, { 'retry-after': '3600' });
  const weekly = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-5.2', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(weekly.status, 429, weekly.body);
  const error = JSON.parse(weekly.body).error;
  assert.equal(error.type, 'rate_limit_error');
  assert.equal(error.code, 'user_weekly_rate_limited');
  assert.match(error.message, /user_weekly_rate_limited/);
  assert.match(error.message, /exceeded your rate limits/);
  assert.equal(weekly.headers['retry-after'], '3600');
  assert.equal(weekly.headers['x-should-retry'], 'false', 'a weekly window does not reopen on a client backoff');
  assert.equal(weekly.body.includes(MARKER), false, `the bearer the upstream echoed is redacted: ${weekly.body}`);
  assert.equal(gateway.copilot.calls.length, 1, 'a 429 is not retried');

  gateway.copilot.handler = (req, res) => json(res, 429, { error: { message: 'Sorry, you have been rate-limited.', code: 'user_global_rate_limited:pro' } });
  const global = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(global.status, 429, global.body);
  assert.equal(JSON.parse(global.body).error.code, 'user_global_rate_limited:pro', 'the plan suffix is kept');
  assert.equal(global.headers['x-should-retry'], undefined);
});

test('a policy-disabled model is refused before any network call, and an upstream policy refusal names the Copilot settings too', async (t) => {
  const gateway = await copilotGateway(t);
  const gated = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gemini-3-pro', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(gated.status, 400, gated.body);
  const error = JSON.parse(gated.body).error;
  assert.equal(error.type, 'invalid_request_error');
  assert.match(error.message, /Copilot settings/);
  assert.match(error.message, /gemini-3-pro/);
  assert.equal(gateway.github.calls.length, 0, 'refused before any session exchange');
  assert.equal(gateway.copilot.calls.length, 0);

  const unknown = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-o9-preview', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(unknown.status, 404, unknown.body);
  assert.match(JSON.parse(unknown.body).error.message, /model-gateway copilot-models refresh/);

  gateway.copilot.handler = (req, res) => json(res, 400, { error: { message: 'The requested model is not supported.', code: 'model_not_supported', type: 'invalid_request_error' } });
  const upstream = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(upstream.status, 400, upstream.body);
  const upstreamError = JSON.parse(upstream.body).error;
  assert.equal(upstreamError.type, 'invalid_request_error');
  assert.equal(upstreamError.code, 'model_not_supported');
  assert.match(upstreamError.message, /Copilot settings/);
  assert.equal(gateway.anthropic.calls.length, 0);
});

test('a tree that is not logged in, or not pinned, gets a clear error naming the login command and makes no call', async (t) => {
  const gateway = await copilotGateway(t, { tree: { token: null } });
  const loggedOut = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(loggedOut.status, 401, loggedOut.body);
  const error = JSON.parse(loggedOut.body).error;
  assert.equal(error.type, 'authentication_error');
  assert.equal(error.code, 'not_logged_in');
  assert.match(error.message, /model-gateway copilot-account login/);
  assert.match(error.message, /alice-work/);

  fs.rmSync(path.join(gateway.state, 'copilot-account.json'));
  const unpinned = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(unpinned.status, 401, unpinned.body);
  assert.equal(JSON.parse(unpinned.body).error.code, 'not_pinned');
  assert.match(JSON.parse(unpinned.body).error.message, /model-gateway copilot-account login/);

  assert.equal(gateway.github.calls.length, 0);
  assert.equal(gateway.copilot.calls.length, 0);
  assert.equal(gateway.anthropic.calls.length, 0, 'no Anthropic fallback');
});

test('two sandbox trees each reach only their own GitHub account and Copilot bearer', async (t) => {
  const github = await startGithub(t);
  const copilot = await stub(t, copilotDefault);
  const work = await copilotGateway(t, { account: ALICE, github, copilot });
  const personal = await copilotGateway(t, { account: BOB, github, copilot });

  const fromWork = await request(work.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'work' }],
  });
  const fromPersonal = await request(personal.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'personal' }],
  });
  assert.equal(fromWork.status, 200, fromWork.body);
  assert.equal(fromPersonal.status, 200, fromPersonal.body);
  const bearerOf = (text) => copilot.calls.find((call) => JSON.parse(call.body).messages.some((m) => m.content === text)).headers.authorization;
  assert.equal(bearerOf('work'), `Bearer ${bearerFor(ALICE.login, 1)}`);
  assert.equal(bearerOf('personal'), `Bearer ${bearerFor(BOB.login, 1)}`);
  assert.equal(github.count('/user', ALICE.token), 1);
  assert.equal(github.count('/user', BOB.token), 1);

  // The personal tree's GitHub token copied into the work tree is refused by
  // the identity check: no Copilot bearer is minted for it and nothing is sent.
  fs.writeFileSync(path.join(work.state, 'copilot', 'github-token.json'), JSON.stringify({ host: 'github.com', token: BOB.token }), { mode: 0o600 });
  const crossed = await request(work.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-4.1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'crossed' }],
  });
  assert.equal(crossed.status, 401, crossed.body);
  assert.equal(JSON.parse(crossed.body).error.code, 'identity_mismatch');
  assert.match(JSON.parse(crossed.body).error.message, /alice-work/);
  assert.equal(crossed.body.includes(MARKER), false);
  assert.equal(github.minted.get(BOB.login), 1, 'no Copilot bearer was minted for the personal account by the work tree');
  assert.equal(copilot.calls.length, 2, 'the crossed request never reached Copilot');
});

test('Claude Code discovery keeps every copilot-* row, not only the ones naming Claude', () => {
  runtime.registerCopilotCacheModels([
    { id: 'gpt-5.2', contextWindow: 400000 },
    { id: 'gemini-3-pro', contextWindow: 1000000 },
  ]);
  try {
    const kept = runtime.gatewayDiscoveryModels([
      { id: 'copilot-gpt-5.2[1m]', display_name: 'Copilot · GPT-5.2' },
      { id: 'copilot-gemini-3-pro[1m]' },
      { id: 'copilot-claude-sonnet-4.5' },
      { id: 'gpt-4o' },
    ]).map(({ id }) => id);
    // SQ-523: a 400k row's stale [1m] id is rewritten to the plain id; the 1M row keeps [1m].
    assert.deepEqual(kept, ['copilot-gpt-5.2', 'copilot-gemini-3-pro[1m]', 'copilot-claude-sonnet-4.5']);
  } finally {
    runtime.registerCopilotCacheModels([]);
  }
});

// ------------------------------------------------ SQ-536 model shortcuts
//
// A user-named shortcut is advertised on /v1/models and resolved on the request
// path, both against the roster this tree actually serves. The Copilot fixture
// is the roster used here because it is the one with rows on both sides of the
// `[1m]` rule (a 400k row without the marker, a 1M row with it).

function writeShortcuts(state, aliases) {
  writePrivate(path.join(state, 'model-profiles.json'), { aliases, profiles: {} });
}

test('a shortcut is advertised next to its target, carrying that row\'s window and [1m] marker, and a new one needs no shim restart', async (t) => {
  const gateway = await copilotGateway(t);
  writeShortcuts(gateway.state, {
    fast: 'copilot-gpt-5.2',
    long: 'copilot-claude-opus-4.9',
    gone: 'copilot-gpt-9',
    hidden: 'copilot-gpt-4.1',
  });

  const rows = JSON.parse((await request(gateway.port, 'GET', '/v1/models')).body).data;
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.ok(byId.has('copilot-gpt-5.2'), `the gateway's own rows are still served: ${[...byId.keys()]}`);
  // The target has no `[1m]` (400k is under the 1M client window), so neither
  // has its shortcut, and the row borrows the target's window outright.
  assert.deepEqual(byId.get('fast'), { id: 'fast', display_name: 'fast → Copilot · GPT-5.2', type: 'model', max_input_tokens: 400000 });
  assert.equal(byId.has('fast[1m]'), false, `${[...byId.keys()]}`);
  // The 1M target does carry `[1m]`, so the shortcut is advertised as `long[1m]`.
  assert.deepEqual(byId.get('long[1m]'), { id: 'long[1m]', display_name: 'long → Copilot · Claude Opus 4.9', type: 'model', max_input_tokens: 1000000 });
  assert.equal(byId.has('long'), false, `${[...byId.keys()]}`);
  // A shortcut to a model that does not exist, and one to a row kept in the
  // cache but below the window floor, are both unadvertised: only a row this
  // tree serves can be named in the picker.
  assert.equal([...byId.keys()].some((id) => id.startsWith('gone')), false, `${[...byId.keys()]}`);
  assert.equal([...byId.keys()].some((id) => id.startsWith('hidden')), false, `${[...byId.keys()]}`);

  // The file is re-read per response, so `alias set` reaches the picker without
  // restarting the shim.
  writeShortcuts(gateway.state, { fast: 'copilot-gpt-5.2', added: 'copilot-claude-sonnet-4.5' });
  const updated = JSON.parse((await request(gateway.port, 'GET', '/v1/models')).body).data.map((row) => row.id);
  assert.ok(updated.includes('added'), `${updated}`);
  assert.ok(updated.includes('fast'), `${updated}`);
  assert.equal(updated.includes('long[1m]'), false, 'a removed shortcut stops being advertised too');
  assert.equal(gateway.anthropic.calls.length, 0, 'listing models never reaches Anthropic');
});

test('a request naming a shortcut routes to the real target, and everything after resolution names the target', async (t) => {
  const gateway = await copilotGateway(t);
  writeShortcuts(gateway.state, { fast: 'copilot-gpt-5.2' });

  // Claude Code sends `--model fast[1m]` as model `fast` plus the context-1m
  // beta header, so this is the exact wire form the gateway has to resolve.
  const response = await request(gateway.port, 'POST', '/v1/messages?beta=true', {
    model: 'fast',
    max_tokens: 2048,
    stream: true,
    output_config: { effort: 'medium' },
    messages: [{ role: 'user', content: 'weather in Paris?' }],
  }, { 'anthropic-beta': 'context-1m-2025-08-07' });

  assert.equal(response.status, 200, response.body);
  assert.equal(gateway.copilot.calls.length, 1, `the shortcut reached Copilot, not the Anthropic passthrough: ${response.body}`);
  const call = gateway.copilot.calls[0];
  assert.equal(call.url, '/responses', 'the target\'s endpoint, not a default');
  assert.equal(JSON.parse(call.body).model, 'gpt-5.2', 'the shortcut never reaches Copilot');
  const { message, error } = assemble(response.body);
  assert.equal(error, null);
  assert.equal(message.model, 'copilot-gpt-5.2', 'the client is told the real target, not the shortcut');
  const logged = routeLog(gateway.home).filter((entry) => entry.backend === 'copilot');
  assert.equal(logged.length, 1, JSON.stringify(routeLog(gateway.home)));
  assert.equal(logged[0].model, 'gpt-5.2', 'the route log records the model that ran');
  assert.equal(gateway.anthropic.calls.length, 0, 'no Anthropic fallback');

  // A shortcut never captures a real id: the target still works under its own
  // name, and an unknown name is still a plain Anthropic passthrough.
  const direct = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-5.2', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(direct.status, 200, direct.body);
  assert.equal(JSON.parse(gateway.copilot.calls[1].body).model, 'gpt-5.2');
});

test('a shortcut whose target is no longer advertised is refused by name, never passed through to Anthropic', async (t) => {
  const gateway = await copilotGateway(t);
  writeShortcuts(gateway.state, { fast: 'copilot-gpt-9', hidden: 'copilot-gpt-4.1' });

  const refused = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'fast', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(refused.status, 404, refused.body);
  const { error } = JSON.parse(refused.body);
  assert.equal(error.type, 'not_found_error');
  assert.match(error.message, /shortcut `fast`/, error.message);
  assert.match(error.message, /copilot-gpt-9/, error.message);
  assert.match(error.message, /model-gateway alias list/, error.message);
  assert.match(error.message, /No Anthropic fallback was used/, error.message);
  assert.equal(gateway.anthropic.calls.length, 0, 'the request is refused, not silently answered by Anthropic');
  assert.equal(gateway.copilot.calls.length, 0, 'and no Copilot call is made either');

  // A row kept in the cache for its window is not advertised, so a shortcut to
  // it is refused the same way -- the model is still reachable by its own id.
  const toHidden = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'hidden', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(toHidden.status, 404, toHidden.body);
  assert.match(JSON.parse(toHidden.body).error.message, /shortcut `hidden`/);

  const logged = routeLog(gateway.home).filter((entry) => entry.backend === 'alias');
  assert.equal(logged.length, 2, JSON.stringify(routeLog(gateway.home)));
  assert.deepEqual(logged.map((entry) => [entry.model, entry.via]), [['fast', 'alias-unresolved'], ['hidden', 'alias-unresolved']]);
});

test('the Copilot test-host override reaches loopback only and fails closed', async () => {
  assert.deepEqual(runtime.copilotTestSessionOptions({}), {});
  const loopback = runtime.copilotTestSessionOptions({ [runtime.COPILOT_TEST_HOSTS_ENV]: JSON.stringify({ github: 'http://127.0.0.1:1', api: 'http://localhost:2', copilotApi: 'http://[::1]:3' }) });
  assert.equal(typeof loopback.fetchImpl, 'function');
  await assert.rejects(loopback.fetchImpl('https://api.github.com/user', {}), /loopback/);
  await assert.rejects(loopback.fetchImpl('https://api.githubcopilot.com/models', {}), /loopback/);
  for (const value of ['{"github":"https://github.com"}', '{"copilotApi":"https://api.githubcopilot.com"}', '{"other":"http://127.0.0.1:1"}', 'not json', '[]']) {
    assert.throws(() => runtime.copilotTestSessionOptions({ [runtime.COPILOT_TEST_HOSTS_ENV]: value }), TypeError, value);
  }
});

test('the codex signature namespace is unchanged by the refactor, and neither backend replays the other\'s signatures', () => {
  const accountId = 'acct-work-1111';
  const legacyTag = crypto.createHash('sha256').update(`model-gateway codex account\0${accountId}`).digest('hex').slice(0, 16);
  const replay = { id: 'rs_1', encryptedContent: 'gAAAAABenc' };
  const codexSignature = codex.encodeReasoningSignature(replay, { accountId });
  assert.equal(codexSignature, `mgw:codex:v1:${legacyTag}:${Buffer.from('rs_1').toString('base64url')}:gAAAAABenc`);
  const copilot = codex.reasoningSignatureNamespace('copilot', ALICE.login);
  const copilotSignature = codex.encodeReasoningSignature(replay, { namespace: copilot });
  assert.equal(copilotSignature.startsWith(`mgw:copilot:v1:${copilotTag(ALICE.login)}:`), true);
  assert.deepEqual(codex.decodeReasoningSignature(copilotSignature, { namespace: copilot }), { ...replay, source: 'gateway' });
  assert.equal(codex.decodeReasoningSignature(copilotSignature, { accountId }), null, 'Copilot-tagged into Codex: dropped');
  assert.equal(codex.decodeReasoningSignature(codexSignature, { namespace: copilot }), null, 'Codex-tagged into Copilot: dropped');
  assert.equal(codex.decodeReasoningSignature(copilotSignature, { namespace: codex.reasoningSignatureNamespace('copilot', BOB.login) }), null, 'another login: dropped');
});

// ------------------------------------------------ SQ-537 per-project profiles
//
// A project selects a profile by sending `x-model-gateway-profile`, which
// Claude Code gets from its own ANTHROPIC_CUSTOM_HEADERS. The shim filters the
// LIST per response (one model cache per tree, one answer per project) and
// resolves shortcuts against the request's profile. Nothing is hidden from the
// request path: an id the filter removes still routes when it is typed.

function writeProfiles(state, { aliases = {}, profiles = {} }) {
  writePrivate(path.join(state, 'model-profiles.json'), { aliases, profiles });
}

function modelIds(port, headers = {}) {
  return request(port, 'GET', '/v1/models', undefined, headers)
    .then(({ body }) => JSON.parse(body).data.map((row) => row.id));
}

test('a selected profile filters the /v1/models answer, keeps its shortcut rows, and leaves every other project\'s answer alone', async (t) => {
  const gateway = await copilotGateway(t);
  writeProfiles(gateway.state, {
    aliases: { fast: 'copilot-gpt-5.2' },
    profiles: {
      web: { allow: ['copilot-claude-*'], aliases: { fast: 'copilot-claude-opus-4.9' } },
      'no-opus': { deny: ['*opus*'] },
    },
  });

  const unfiltered = await modelIds(gateway.port);
  assert.ok(unfiltered.includes('copilot-gpt-5.2'), `${unfiltered}`);
  assert.ok(unfiltered.includes('copilot-claude-opus-4.9[1m]'), `${unfiltered}`);

  const web = await modelIds(gateway.port, { 'x-model-gateway-profile': 'web' });
  assert.equal(web.includes('copilot-gpt-5.2'), false, `the allow list hides the GPT row: ${web}`);
  assert.ok(web.includes('copilot-claude-sonnet-4.5'), `${web}`);
  // The profile's own `fast` wins, so the shortcut row borrows the 1M row's
  // window and its [1m] marker instead of the 400k row's.
  assert.equal(web.includes('fast'), false, `${web}`);
  assert.ok(web.includes('fast[1m]'), `${web}`);

  const noOpus = await modelIds(gateway.port, { 'x-model-gateway-profile': 'no-opus' });
  assert.equal(noOpus.some((id) => id.startsWith('copilot-claude-opus')), false, `${noOpus}`);
  assert.ok(noOpus.includes('fast'), `the tree shortcut is unchanged for a profile that does not override it: ${noOpus}`);

  // An unknown name, and one this tree could never have written, both answer
  // with the full roster rather than an empty or partial one.
  for (const header of ['nope', 'Web', 'two words', '']) {
    assert.deepEqual(await modelIds(gateway.port, { 'x-model-gateway-profile': header }), unfiltered, `profile header ${JSON.stringify(header)}`);
  }
  assert.deepEqual(await modelIds(gateway.port), unfiltered, 'no header, no filtering');
  assert.equal(gateway.anthropic.calls.length, 0, 'listing models never reaches Anthropic');
});

test('a profile shortcut wins on the request path, and a filtered-out model still routes when its id is typed', async (t) => {
  const gateway = await copilotGateway(t);
  writeProfiles(gateway.state, {
    aliases: { fast: 'copilot-gpt-5.2' },
    profiles: { web: { allow: ['copilot-claude-*'], aliases: { fast: 'copilot-claude-sonnet-4.5' } } },
  });

  const body = { model: 'fast', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] };
  const viaProfile = await request(gateway.port, 'POST', '/v1/messages', body, { 'x-model-gateway-profile': 'web' });
  assert.equal(viaProfile.status, 200, viaProfile.body);
  assert.equal(gateway.copilot.calls[0].url, '/v1/messages', 'the profile target\'s own endpoint');
  assert.equal(JSON.parse(gateway.copilot.calls[0].body).model, 'claude-sonnet-4.5');

  // The same name, with no profile, still resolves to the tree shortcut.
  const viaTree = await request(gateway.port, 'POST', '/v1/messages', body);
  assert.equal(viaTree.status, 200, viaTree.body);
  assert.equal(gateway.copilot.calls[1].url, '/responses');
  assert.equal(JSON.parse(gateway.copilot.calls[1].body).model, 'gpt-5.2');

  // The filter hides rows and nothing else (the SQ-521 stance): copilot-gpt-5.2
  // is not in `web`'s list, and typing it still routes.
  const hidden = await request(gateway.port, 'POST', '/v1/messages', {
    model: 'copilot-gpt-5.2', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
  }, { 'x-model-gateway-profile': 'web' });
  assert.equal(hidden.status, 200, hidden.body);
  assert.equal(JSON.parse(gateway.copilot.calls[2].body).model, 'gpt-5.2');
  assert.equal(gateway.anthropic.calls.length, 0, 'no Anthropic fallback on any of the three');
});
