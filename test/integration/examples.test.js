'use strict';

// FS-FMT-8 FS-DRIFT-3: the flows in examples/ (Import > Examples in the
// editor, https://nodered.org/docs/creating-nodes/examples) work as described.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { makeUserDir, startNodeRed } = require('../helpers/nr.js');
const { listFiles } = require('../helpers/fixture.js');

const EXAMPLES = path.join(__dirname, '..', '..', 'examples');

async function example(name, tabId, env = []) {
  const nodes = JSON.parse(await fs.readFile(path.join(EXAMPLES, name), 'utf8'));
  return [{ id: tabId, type: 'tab', label: 'Example', disabled: false, info: '', env }, ...nodes.map((n) => ({ ...n, z: tabId }))];
}

test('examples/ holds only importable flow files', async () => {
  for (const name of await fs.readdir(EXAMPLES)) {
    assert.match(name, /^\d{2}-[a-z0-9-]+\.json$/);
    const nodes = JSON.parse(await fs.readFile(path.join(EXAMPLES, name), 'utf8'));
    assert.ok(Array.isArray(nodes) && nodes.length > 0);
    const ids = new Set(nodes.map((n) => n.id));
    assert.equal(ids.size, nodes.length, `${name}: duplicate IDs`);
    for (const node of nodes) {
      assert.ok(!node.z, `${name}: ${node.id} must not be bound to a tab`);
      for (const port of node.wires || []) for (const target of port) assert.ok(ids.has(target), `${name}: dangling wire ${target}`);
    }
  }
});

test('FS-FMT-8 example 01 produces the extracted files it describes', async () => {
  const flows = await example('01-what-gets-split.json', 'e01aaaaaaaaaaaaa');
  const userDir = await makeUserDir({ flows });
  const nr = await startNodeRed({ userDir });
  try {
    await nr.waitStatus((s) => s.state === 'complete');
    // Node-RED lists the module under Import > Examples.
    const listed = await nr.request('GET', '/library/examples/flows', { user: 'admin' });
    assert.ok(JSON.stringify(listed.json).includes('@redkern/node-red-flow-splitter'));
    const served = await nr.request('GET', '/library/examples/flows/@redkern/node-red-flow-splitter/01-what-gets-split', { user: 'admin' });
    assert.equal(served.json.length, 7);
    const files = await listFiles(path.join(userDir, 'src'));
    for (const re of [/\/calc-bonus--c3e5a7b9\.js$/, /\/calc-bonus--c3e5a7b9\.initialize\.js$/, /\/calc-bonus--c3e5a7b9\.finalize\.js$/, /\/calc-bonus--c3e5a7b9\.md$/, /\/bonus-message--d4f6b8e0\.mustache$/, /\/status-page--e7b9d1f3\.html$/, /\/what-redkern-node-red-flow-splitter-writes--5f1c2e8a\.md$/]) {
      assert.ok(files.some((f) => re.test(f)), `${re} not in ${files.join(', ')}`);
    }
  } finally {
    await nr.stop();
  }
});

test('FS-DRIFT-3 example 02 calls verify with a read token and keeps the result in flow context', async () => {
  const token = 'static-read-token-for-the-drift-check-example-0001';
  const userDir = await makeUserDir({ flows: [] });
  const nr = await startNodeRed({ userDir, staticReadToken: token });
  try {
    await nr.waitStatus((s) => s.state === 'complete');
    const tabId = 'e02aaaaaaaaaaaaa';
    const flows = await example('02-drift-check.json', tabId, [
      { name: 'REDKERN_SPLITTER_VERIFY_URL', value: `${nr.base}/redkern/splitter/verify`, type: 'str' },
      { name: 'REDKERN_SPLITTER_TOKEN', value: token, type: 'str' }
    ]);
    // Fire immediately instead of after 30 s.
    flows.find((n) => n.type === 'inject').onceDelay = '0.1';
    await nr.deploy(flows, 'full');
    let result = null;
    const until = Date.now() + 10_000;
    while (Date.now() < until) {
      const res = await nr.request('GET', `/context/flow/${tabId}/splitterVerify`, { user: 'admin' });
      if (res.status === 200 && res.json && res.json.msg && res.json.msg !== '(undefined)') { result = JSON.parse(res.json.msg); break; }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.ok(result, 'verify result stored in flow context');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.drift, []);
  } finally {
    await nr.stop();
  }
});
