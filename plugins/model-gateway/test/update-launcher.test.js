'use strict';

// The stable updater launcher (hooks/registry-writer.js) runs `setup` from the
// highest installed model-gateway version. setup is also where a tree updated
// from a claude-code-proxy-era gateway retires that proxy (SQ-493).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnGatewayProcessSync } = require('./support.js');

const writer = require('../hooks/registry-writer.js');

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-update-launcher-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('stable updater launches the highest installed model-gateway version', (t) => {
  const home = temporaryDirectory(t);
  const registryDirectory = path.join(home, '.claude', 'plugins');
  const oldInstall = path.join(home, 'model-gateway-0.1.9');
  const newInstall = path.join(home, 'model-gateway-0.1.10');
  const result = path.join(home, 'result.json');
  for (const install of [oldInstall, newInstall]) {
    fs.mkdirSync(path.join(install, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(install, 'bin', 'model-gateway.js'), "require('node:fs').writeFileSync(process.env.MODEL_GATEWAY_TEST_RESULT, JSON.stringify([process.argv[1], ...process.argv.slice(2)]));\n");
  }
  fs.mkdirSync(registryDirectory, { recursive: true });
  fs.writeFileSync(path.join(registryDirectory, 'installed_plugins.json'), JSON.stringify({
    plugins: {
      'model-gateway@loadout': [
        { version: '0.1.9', installPath: oldInstall },
        { version: '0.1.10', installPath: newInstall },
      ],
    },
  }));
  const launcher = writer.writeUpdateLauncher({ home }).file;

  const run = spawnGatewayProcessSync(process.execPath, [launcher], {
    encoding: 'utf8',
    env: { ...process.env, MODEL_GATEWAY_CLAUDE_HOME: path.join(home, '.claude'), MODEL_GATEWAY_TEST_RESULT: result },
  });

  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(result, 'utf8')), [path.join(newInstall, 'bin', 'model-gateway.js'), 'setup']);
});
