'use strict';

// Real Node-RED 5 runtime, one child process per scenario, Admin API only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeUserDir, startNodeRed } = require('../helpers/nr.js');
const { listFiles } = require('../helpers/fixture.js');

const T = 't1aaaaaaaaaaaaaa';
const baseFlows = () => [
  { id: T, type: 'tab', label: 'Main', disabled: false, info: '' },
  { id: 'f1aaaaaaaaaaaaaa', type: 'function', z: T, name: 'calc', func: 'return msg;', outputs: 1, timeout: 0, noerr: 0, initialize: '', finalize: '', libs: [], x: 100, y: 100, wires: [['d1aaaaaaaaaaaaaa']] },
  { id: 'd1aaaaaaaaaaaaaa', type: 'debug', z: T, name: 'one', active: true, x: 300, y: 100, wires: [] },
  { id: 'd2aaaaaaaaaaaaaa', type: 'debug', z: T, name: 'two', active: true, x: 300, y: 200, wires: [] }
];
const clone = (v) => JSON.parse(JSON.stringify(v));

async function readAudit(src) {
  const text = await fs.readFile(path.join(src, '.redkern-splitter/audit.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function withNodeRed(options, fn) {
  const userDir = await makeUserDir(options);
  const nr = await startNodeRed({ userDir, ...options });
  try {
    await fn(nr, userDir);
  } finally {
    await nr.stop();
  }
}

test('FS-STD-1 FS-SPL-1 FS-SPL-2 FS-AUD-4 FS-AUD-5 FS-PRJ-2 plugin splits at startup and after each deploy; user comes from flows.set', async () => {
  await withNodeRed({ flows: baseFlows(), logLevel: 'info' }, async (nr, userDir) => {
    const src = path.join(userDir, 'src');
    const first = await nr.waitStatus((s) => s.state === 'complete');
    assert.equal(first.lastPass.type, 'startup');
    assert.deepEqual(await listFiles(src), [
      '.redkern-splitter/.gitignore', '.redkern-splitter/audit.jsonl', '.redkern-splitter/manifest.json', 'tabs-order.json', 'tabs/main--t1aaaaaa.json', 'tabs/main--t1aaaaaa/calc--f1aaaaaa.js'
    ]);
    assert.equal(await fs.readFile(path.join(userDir, '.gitattributes'), 'utf8'), 'flows.json -diff linguist-generated=true\n');

    // Function edit, deployed as "modified nodes".
    const f = baseFlows();
    f[1].func = 'msg.x = 1;\nreturn msg;';
    const rev = await nr.deploy(f, 'nodes');
    const afterFn = await nr.waitStatus((s) => s.lastPass?.rev === rev);
    assert.equal(afterFn.lastPass.written, 1);
    assert.equal(afterFn.lastPass.user, 'admin');
    assert.equal(await fs.readFile(path.join(src, 'tabs/main--t1aaaaaa/calc--f1aaaaaa.js'), 'utf8'), 'msg.x = 1;\nreturn msg;');

    // Rewire only (diff.rewired) with a "modified flows" deploy.
    const g = clone(f);
    g[1].wires = [['d2aaaaaaaaaaaaaa']];
    const rev2 = await nr.deploy(g, 'flows');
    const afterWire = await nr.waitStatus((s) => s.lastPass?.rev === rev2);
    assert.equal(afterWire.lastPass.written, 1);
    assert.match(await fs.readFile(path.join(src, 'tabs/main--t1aaaaaa.json'), 'utf8'), /d2aaaaaaaaaaaaaa"\n\s+\]\n\s+\]/);

    // Move only: invisible to Node-RED's diff, still written.
    const h = clone(g);
    h[2].x = 555;
    const rev3 = await nr.deploy(h, 'flows');
    const afterMove = await nr.waitStatus((s) => s.lastPass?.rev === rev3);
    assert.equal(afterMove.lastPass.written, 1);
    assert.match(await fs.readFile(path.join(src, 'tabs/main--t1aaaaaa.json'), 'utf8'), /"x": 555/);

    // Deploy with no change: no file, no manifest, no audit change.
    const before = await fs.readFile(path.join(src, '.redkern-splitter/audit.jsonl'), 'utf8');
    const manifestBefore = await fs.readFile(path.join(src, '.redkern-splitter/manifest.json'), 'utf8');
    const rev4 = await nr.deploy(clone(h), 'full');
    await nr.waitStatus((s) => s.lastPass?.rev === rev4);
    assert.equal(await fs.readFile(path.join(src, '.redkern-splitter/audit.jsonl'), 'utf8'), before);
    assert.equal(await fs.readFile(path.join(src, '.redkern-splitter/manifest.json'), 'utf8'), manifestBefore);

    const audit = await readAudit(src);
    assert.deepEqual(audit.map((r) => r.event), ['startup-sync', 'deploy', 'deploy', 'deploy']);
    assert.deepEqual(audit.slice(1).map((r) => r.user), ['admin', 'admin', 'admin']);
    assert.deepEqual(audit.slice(1).map((r) => r.deployType), ['nodes', 'flows', 'flows']);
    assert.match(nr.output(), /\[redkern:splitter\] \[redkern-flow-splitter\] \{"audit":/);
    // FS-PRJ-2: the plugin never commits; the user dir is not even a Git repository.
    await assert.rejects(fs.access(path.join(userDir, '.git')));
  });
});

test('optional position suppression keeps deployed layout in flows.json and reports ignored differences', async () => {
  const files = { '.config.redkern-splitter.json': JSON.stringify({ ignorePositionChanges: true, collapseMetadataDiff: true }) };
  await withNodeRed({ flows: baseFlows(), files, logLevel: 'info' }, async (nr, userDir) => {
    await nr.waitStatus((s) => s.state === 'complete');
    const src = path.join(userDir, 'src');
    const tabPath = path.join(src, 'tabs/main--t1aaaaaa.json');
    const manifestPath = path.join(src, '.redkern-splitter/manifest.json');
    const auditPath = path.join(src, '.redkern-splitter/audit.jsonl');
    const before = await Promise.all([tabPath, manifestPath, auditPath].map((file) => fs.readFile(file, 'utf8')));
    const moved = baseFlows();
    moved[2].x = 555;
    const rev = await nr.deploy(moved, 'flows');
    await nr.waitStatus((s) => s.lastPass?.rev === rev);
    assert.deepEqual(await Promise.all([tabPath, manifestPath, auditPath].map((file) => fs.readFile(file, 'utf8'))), before);
    const saved = JSON.parse(await fs.readFile(path.join(userDir, 'flows.json'), 'utf8'));
    assert.equal(saved.find((node) => node.id === moved[2].id).x, 555);
    const verify = await nr.request('GET', '/redkern/splitter/verify', { user: 'admin' });
    assert.equal(verify.json.ok, true);
    assert.deepEqual(verify.json.comparison.ignoredPositions, [moved[2].id]);
    assert.match(await fs.readFile(path.join(userDir, '.gitattributes'), 'utf8'), /gitlab-generated/);
    assert.match(nr.output(), /src\/ may contain stale node positions/);
  });
});

test('FS-SEC-1 FS-REL-1 routes need permissions; reload is off by default', async () => {
  await withNodeRed({ flows: baseFlows() }, async (nr) => {
    await nr.waitStatus((s) => s.state === 'complete');
    assert.equal((await nr.request('GET', '/redkern/splitter/status')).status, 401);
    assert.equal((await nr.request('GET', '/redkern/splitter/status', { user: 'reader' })).status, 200);
    const verify = await nr.request('GET', '/redkern/splitter/verify', { user: 'reader' });
    assert.equal(verify.status, 200);
    assert.equal(verify.json.ok, true, JSON.stringify(verify.json));
    assert.equal((await nr.request('POST', '/redkern/splitter/reload', { user: 'reader', body: {} })).status, 401);
    const denied = await nr.request('POST', '/redkern/splitter/reload', { user: 'admin', body: {} });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, 'RELOAD_DISABLED');
  });
});

test('FS-REL-2 FS-DRIFT-3 reload rebuilds from src/ through the Admin API with the caller token', async () => {
  await withNodeRed({ flows: baseFlows(), env: { REDKERN_SPLITTER_RELOAD_ENABLED: 'true' } }, async (nr, userDir) => {
    const src = path.join(userDir, 'src');
    await nr.waitStatus((s) => s.state === 'complete');
    assert.equal((await nr.request('POST', '/redkern/splitter/reload', { user: 'reader', body: {} })).status, 401);
    await fs.writeFile(path.join(src, 'tabs/main--t1aaaaaa/calc--f1aaaaaa.js'), 'return null;');
    const verify = await nr.request('GET', '/redkern/splitter/verify', { user: 'admin' });
    assert.equal(verify.json.ok, false);
    assert.deepEqual(verify.json.drift, [{ path: 'tabs/main--t1aaaaaa/calc--f1aaaaaa.js', kind: 'modified' }]);
    const status = await nr.waitStatus((s) => s.state === 'drift');
    assert.equal(status.drift.length, 1);

    const res = await nr.request('POST', '/redkern/splitter/reload', { user: 'admin', body: {} });
    assert.equal(res.status, 200, res.text);
    const after = await nr.waitStatus((s) => s.lastPass?.rev === res.json.rev);
    assert.equal(after.state, 'complete');
    const flows = await nr.request('GET', '/flows', { user: 'admin', headers: { 'node-red-api-version': 'v2' } });
    assert.equal(flows.json.flows.find((n) => n.id === 'f1aaaaaaaaaaaaaa').func, 'return null;');
    const audit = await readAudit(src);
    assert.ok(audit.some((r) => r.event === 'drift'));
    const reloadRecord = audit.find((r) => r.event === 'reload' && r.flowsRev === res.json.rev);
    assert.ok(reloadRecord, JSON.stringify(audit.map((r) => r.event)));
    const deployRecord = audit.find((r) => r.event === 'deploy' && r.flowsRev === res.json.rev);
    assert.equal(deployRecord.user, 'admin');
  });
});

test('FS-STD-4 REDKERN_SPLITTER_ENABLED=false switches the plugin off', async () => {
  await withNodeRed({ flows: baseFlows(), env: { REDKERN_SPLITTER_ENABLED: 'false' } }, async (nr, userDir) => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    await assert.rejects(fs.access(path.join(userDir, 'src')));
    // The sidebar learns why it is off.
    const status = await nr.request('GET', '/redkern/splitter/status', { user: 'admin' });
    assert.equal(status.status, 200);
    assert.equal(status.json.state, 'disabled');
  });
});

test('workers never split project files unless explicitly configured as master', async () => {
  await withNodeRed({ flows: baseFlows(), env: { REDKERN_SPLITTER_ROLE: 'worker' } }, async (nr, userDir) => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    await assert.rejects(fs.access(path.join(userDir, 'src')));
    const status = await nr.request('GET', '/redkern/splitter/status', { user: 'admin' });
    assert.equal(status.status, 200);
    assert.equal(status.json.state, 'disabled');
    assert.equal(status.json.disabledReason.code, 'NOT_MASTER');
  });
});

test('Section 8 old and new plugin together: the new one goes to error and writes nothing', async () => {
  await withNodeRed({ flows: baseFlows(), legacyPlugin: true }, async (nr, userDir) => {
    const status = await nr.waitStatus((s) => s.state === 'error');
    assert.equal(status.lastError.code, 'LEGACY_PLUGIN_PRESENT');
    await assert.rejects(fs.access(path.join(userDir, 'src')));
  });
});

test('FS-PRJ-1 with Node-RED Projects the plugin works in the active project directory', async () => {
  const projectFiles = {
    'projects/demo/package.json': JSON.stringify({ name: 'demo', version: '0.0.1', 'node-red': { settings: { flowFile: 'flows.json', credentialsFile: 'flows_cred.json' } } }),
    'projects/demo/flows.json': JSON.stringify(baseFlows()),
    '.config.projects.json': JSON.stringify({ activeProject: 'demo', projects: { demo: { credentialSecret: false } } })
  };
  const userDir = await makeUserDir({ flows: [], files: projectFiles });
  const projectDir = path.join(userDir, 'projects', 'demo');
  execFileSync('git', ['init', '-q'], { cwd: projectDir });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'], { cwd: projectDir });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: projectDir });
  const nr = await startNodeRed({ userDir, projects: true });
  try {
    const status = await nr.waitStatus((s) => s.state === 'complete');
    assert.equal(status.project.project, 'demo');
    const files = await listFiles(path.join(projectDir, 'src'));
    assert.ok(files.includes('tabs/main--t1aaaaaa.json'));
    await assert.rejects(fs.access(path.join(userDir, 'src')));
    assert.match(await fs.readFile(path.join(projectDir, '.gitattributes'), 'utf8'), /flows\.json -diff linguist-generated=true/);
  } finally {
    await nr.stop();
  }
});

test('FS-SPL-2 deploys while the runtime is stopped are still split (no flows:started)', async () => {
  await withNodeRed({ flows: baseFlows(), settings: { runtimeState: { enabled: true } } }, async (nr, userDir) => {
    await nr.waitStatus((s) => s.state === 'complete');
    const stop = await nr.request('POST', '/flows/state', { user: 'admin', body: { state: 'stop' } });
    assert.equal(stop.status, 200, stop.text);
    const f = baseFlows();
    f[1].func = 'return "while stopped";';
    const rev = await nr.deploy(f, 'nodes');
    await nr.waitStatus((s) => s.lastPass?.rev === rev);
    assert.equal(await fs.readFile(path.join(userDir, 'src/tabs/main--t1aaaaaa/calc--f1aaaaaa.js'), 'utf8'), 'return "while stopped";');
  });
});

test('FS-SPL-1 a broken project config does not stop later deploys from being split', async () => {
  await withNodeRed({ flows: baseFlows(), files: { '.config.redkern-splitter.json': 'null' } }, async (nr, userDir) => {
    const first = await nr.waitStatus((s) => s.state === 'complete');
    assert.equal(first.lastPass.type, 'startup');
    await fs.writeFile(path.join(userDir, '.config.redkern-splitter.json'), '{}');
    const f = baseFlows();
    f[1].func = 'return 42;';
    const rev = await nr.deploy(f, 'full');
    const after = await nr.waitStatus((s) => s.lastPass?.rev === rev);
    assert.equal(after.state, 'complete');
    assert.equal(await fs.readFile(path.join(userDir, 'src/tabs/main--t1aaaaaa/calc--f1aaaaaa.js'), 'utf8'), 'return 42;');
  });
});

test('FS-SPL-2 a full deploy that only changes tab info is written (Node-RED reports no diff for it)', async () => {
  await withNodeRed({ flows: baseFlows() }, async (nr, userDir) => {
    await nr.waitStatus((s) => s.state === 'complete');
    const f = baseFlows();
    f[0].info = 'Owner: CRM team';
    const rev = await nr.deploy(f, 'flows');
    await nr.waitStatus((s) => s.lastPass?.rev === rev);
    assert.equal(await fs.readFile(path.join(userDir, 'src/tabs/main--t1aaaaaa/main--t1aaaaaa.md'), 'utf8'), 'Owner: CRM team');
    const verify = await nr.request('GET', '/redkern/splitter/verify', { user: 'admin' });
    assert.equal(verify.json.ok, true, JSON.stringify(verify.json));
  });
});
