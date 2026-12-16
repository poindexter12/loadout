'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { codexSse, spawnGatewayProcess } = require('./support.js');
const { sanitizeToolSchemas } = require('../lib/tool-schema.js');

const CLI = path.join(__dirname, '..', 'bin', 'model-gateway.js');

// The exact pattern Claude Code's Artifact tool carries on its `field`
// parameter, which OpenAI's function-schema validator rejects with
// "is not a 'regex'" and which 400s the whole request.
const ARTIFACT_FIELD_PATTERN = '^(?!__.*__$)[^\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}"\\\\./[\\]]{1,200}$';
const SUPPORTED_PATTERN = '^wf_[a-z0-9-]{6,}$';
const LOOKBEHIND_PATTERN = '(?<=x)y';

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

const artifactTool = () => ({
  name: 'Artifact',
  description: 'Artifact fixture',
  input_schema: {
    type: 'object',
    properties: {
      field: { type: 'string', pattern: ARTIFACT_FIELD_PATTERN },
      resumeFromRunId: { type: 'string', pattern: SUPPORTED_PATTERN },
      nested: {
        type: 'object',
        // A property genuinely named "pattern" holds a schema object, not a
        // regex string, and must survive untouched.
        properties: { pattern: { type: 'string' } },
      },
      writes: {
        type: 'array',
        items: { type: 'object', properties: { doc_id: { type: 'string', pattern: LOOKBEHIND_PATTERN } } },
      },
    },
    propertyNames: { pattern: ARTIFACT_FIELD_PATTERN },
  },
});

test('sanitizeToolSchemas strips only patterns the backend cannot parse', () => {
  const [tool] = sanitizeToolSchemas([artifactTool()]);
  const { properties, propertyNames } = tool.input_schema;

  assert.equal('pattern' in properties.field, false, 'unicode property escape must be stripped');
  assert.equal('pattern' in properties.writes.items.properties.doc_id, false, 'lookbehind must be stripped');
  assert.equal('pattern' in propertyNames, false, 'propertyNames pattern must be stripped');

  assert.equal(properties.resumeFromRunId.pattern, SUPPORTED_PATTERN, 'supported pattern must survive');
  assert.deepEqual(properties.nested.properties.pattern, { type: 'string' }, 'a property named "pattern" is not a regex');
  assert.equal(properties.field.type, 'string', 'sibling keys are preserved');
});

test('sanitizeToolSchemas leaves clean tool lists by reference', () => {
  const tools = [{ name: 'Bash', input_schema: { type: 'object', properties: { cmd: { type: 'string', pattern: SUPPORTED_PATTERN } } } }];
  assert.equal(sanitizeToolSchemas(tools), tools);
  assert.equal(sanitizeToolSchemas(undefined), undefined);
});

// The tools a Responses request carries: top-level `tools`, or in the lite
// form some Codex models use, an `additional_tools` input item.
function codexTools(body) {
  return body.tools || body.input.find((item) => item.type === 'additional_tools')?.tools || [];
}

test('Codex requests forward sanitized schemas while Anthropic passthrough stays byte-identical', async (t) => {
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
      res.end(JSON.stringify({ type: 'message', model: 'claude-opus-5[1m]', content: [] }));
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

  const body = {
    model: 'claude-gpt-5.6-sol',
    max_tokens: 32,
    messages: [{ role: 'user', content: 'publish something' }],
    tools: [artifactTool()],
  };
  assert.equal((await request(shimPort, '/v1/messages', JSON.stringify(body))).status, 200);

  const forwarded = codexTools(forwardedToCodex[0])[0].parameters;
  assert.equal('pattern' in forwarded.properties.field, false);
  assert.equal('pattern' in forwarded.propertyNames, false);
  assert.equal(forwarded.properties.resumeFromRunId.pattern, SUPPORTED_PATTERN);
  assert.equal(JSON.stringify(forwardedToCodex[0]).includes('\\p{'), false);

  // Claude models keep their own byte-identical forwarding: the sanitizer is a
  // Codex-backend workaround and must never touch an Anthropic-bound request.
  const anthropicRaw = JSON.stringify({ ...body, model: 'claude-opus-5[1m]' }, null, 2);
  assert.equal((await request(shimPort, '/v1/messages', anthropicRaw)).status, 200);
  assert.equal(forwardedToAnthropic, anthropicRaw);
  assert.equal(forwardedToCodex.length, 1);
});
