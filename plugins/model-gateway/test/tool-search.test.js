'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { codexSse, spawnGatewayProcess } = require('./support.js');

const CLI = path.join(__dirname, '..', 'bin', 'model-gateway.js');

function waitForListeningPort(child) {
  return new Promise((resolve, reject) => {
    let buffered = '';
    const timeout = setTimeout(() => reject(new Error(`model-gateway did not report a listening port: ${buffered}`)), 5000);
    const onData = (chunk) => {
      buffered += chunk;
      const match = buffered.match(/listening on 127\.0\.0\.1:(\d+)/);
      if (!match) return;
      clearTimeout(timeout);
      child.stdout.off('data', onData);
      resolve(Number(match[1]));
    };
    child.stdout.on('data', onData);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('exit', (code, signal) => { clearTimeout(timeout); reject(new Error(`model-gateway exited before reporting a listening port (${code ?? signal}): ${buffered}`)); });
  });
}

function request(port, pathname, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: body == null ? 'GET' : 'POST',
      path: pathname,
      headers: body == null ? {} : {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function waitForHealthz(port) {
  const deadline = Date.now() + 5000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await request(port, '/healthz');
      if (response.status === 200) return;
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw lastError || new Error('shim did not become healthy');
}

function tool(name, deferLoading) {
  const definition = {
    name,
    description: `${name} fixture`,
    input_schema: { type: 'object', properties: {} },
  };
  if (deferLoading !== undefined) definition.defer_loading = deferLoading;
  return definition;
}

// The tools a Responses request carries: top-level `tools`, or in the lite
// form some Codex models use, an `additional_tools` input item.
function codexTools(body) {
  return body.tools || body.input.find((item) => item.type === 'additional_tools')?.tools || [];
}

test('Codex tool search resolves references while Anthropic passthrough stays byte-identical', async (t) => {
  let shimPort;
  const forwardedToCodex = [];
  // A stand-in Codex backend: forwardedToCodex holds the Responses requests the
  // direct backend sent it (support.js pins the fixture login for serve-shim).
  const codex = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      forwardedToCodex.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(codexSse({ model: 'gpt-5.6-sol' }));
    });
  });
  const codexPort = await new Promise((resolve) => codex.listen(0, '127.0.0.1', () => resolve(codex.address().port)));
  t.after(() => codex.close());

  let forwardedToAnthropic;
  const anthropic = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      forwardedToAnthropic = Buffer.concat(chunks).toString();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'message', model: 'claude-opus-4-8[1m]', content: [] }));
    });
  });
  const anthropicPort = await new Promise((resolve) => {
    anthropic.listen(0, '127.0.0.1', () => resolve(anthropic.address().port));
  });
  t.after(() => anthropic.close());

  const child = spawnGatewayProcess(t, process.execPath, [CLI, 'serve-shim'], {
    env: {
      ...process.env,
      CODEX_GATEWAY_PORT: '0',
      CODEX_GATEWAY_CODEX_ENDPOINT: `http://127.0.0.1:${codexPort}/backend-api/codex/responses`,
      CODEX_GATEWAY_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${anthropicPort}`,
      CODEX_GATEWAY_REQUEST_LOG: '0',
      CODEX_GATEWAY_SENTRY: '0',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => child.kill());
  shimPort = await waitForListeningPort(child);
  await waitForHealthz(shimPort);

  const models = JSON.parse((await request(shimPort, '/v1/models')).body).data;
  assert.ok(models.some(({ id }) => id === 'claude-gpt-5.6-sol[1m]'));

  const tools = [
    tool('ToolSearch'),
    tool('Bash', false),
    tool('mcp__sidequest_board__list', true),
    tool('mcp__sidequest_board__comments', true),
  ];
  const initial = JSON.stringify({
    model: 'claude-gpt-5.6-sol',
    max_tokens: 32,
    messages: [{ role: 'user', content: 'Find the board list tool' }],
    tools,
  });
  assert.equal((await request(shimPort, '/v1/messages', initial)).status, 200);
  assert.deepEqual(codexTools(forwardedToCodex[0]).map(({ name }) => name), ['ToolSearch', 'Bash']);
  assert.equal(codexTools(forwardedToCodex[0]).some((entry) => 'defer_loading' in entry), false);

  const followUpBody = {
    model: 'claude-gpt-5.6-sol',
    max_tokens: 32,
    messages: [
      { role: 'user', content: 'Find the board list tool' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'search-1', name: 'ToolSearch', input: { query: 'list board tickets' } }],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'search-1',
          content: [
            { type: 'text', text: 'Found one tool' },
            { type: 'tool_reference', tool_name: 'mcp__sidequest_board__list' },
          ],
        }],
      },
    ],
    tools,
  };
  const followUp = JSON.stringify(followUpBody);
  assert.equal((await request(shimPort, '/v1/messages', followUp)).status, 200);
  assert.deepEqual(codexTools(forwardedToCodex[1]).map(({ name }) => name), [
    'ToolSearch',
    'Bash',
    'mcp__sidequest_board__list',
  ]);
  assert.equal(codexTools(forwardedToCodex[1]).some((entry) => 'defer_loading' in entry), false);
  // The tool_result reaches Codex as the ToolSearch call's output, with the
  // tool_reference rewritten to text.
  const searchOutput = forwardedToCodex[1].input.find((item) => item.type === 'function_call_output' && item.call_id === 'search-1');
  assert.ok(searchOutput, JSON.stringify(forwardedToCodex[1].input));
  const outputText = JSON.stringify(searchOutput.output);
  assert.match(outputText, /Found one tool/);
  assert.match(outputText, /Tool reference: mcp__sidequest_board__list/);
  assert.equal(JSON.stringify(forwardedToCodex[1]).includes('tool_reference'), false);

  const anthropicRaw = JSON.stringify({ ...followUpBody, model: 'claude-opus-4-8[1m]' }, null, 2);
  assert.equal((await request(shimPort, '/v1/messages', anthropicRaw)).status, 200);
  assert.equal(forwardedToAnthropic, anthropicRaw);
  assert.equal(forwardedToCodex.length, 2);
});
