'use strict';

// Regression tests for the pre-release review: each test reproduces a defect
// that was found and fixed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { makeFlows, tempProject, makeEngine, clone, snapshot, listFiles } = require('../helpers/fixture.js');
const { SplitLock } = require('../../lib/lock.js');
const { FsOps } = require('../../lib/fsops.js');
const { indexFlows, unitBases, renderUnit } = require('../../lib/split.js');
const { assemble } = require('../../lib/build.js');
const { compareFlows } = require('../../lib/verify.js');
const { sha256 } = require('../../lib/naming.js');
const { safeError } = require('../../lib/engine.js');
const { main } = require('../../bin/redkern-flow-splitter.js');
const { createPodTerminationChecker } = require('../../lib/kubernetes.js');

const small = () => makeFlows({ tabs: 3, nodesPerTab: 4, functionsPerTab: 1, configs: 1 });

test('FS-POD-2 Kubernetes stale-lock recovery requires proof that the exact pod UID stopped', async () => {
  const owner = { podName: 'splitter-0', podNamespace: 'flows', podUid: 'uid-old' };
  const env = { KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT_HTTPS: '443' };
  const readFile = async (file) => file.endsWith('/token') ? 'token' : Buffer.from('ca');
  const check = (status, body) => createPodTerminationChecker({ env, readFile, requestPod: async () => ({ status, body: JSON.stringify(body) }) });
  assert.equal(await createPodTerminationChecker({ env, readFile, requestPod: async () => ({ status: 404 }) })(owner), true);
  assert.equal(await check(200, { metadata: { uid: 'uid-new' }, status: { phase: 'Running' } })(owner), true);
  assert.equal(await check(200, { metadata: { uid: 'uid-old' }, status: { phase: 'Failed' } })(owner), true);
  assert.equal(await check(200, { metadata: { uid: 'uid-old' }, status: { phase: 'Running' } })(owner), false);
  assert.equal(await check(200, { metadata: { uid: 'uid-old' }, status: { phase: 'Pending' } })(owner), false);
  assert.equal(await check(403, {})(owner), false);
  assert.equal(await createPodTerminationChecker({ env, readFile, requestPod: async () => { throw new Error('timeout'); } })(owner), false);
  assert.equal(await createPodTerminationChecker({ env: {}, readFile, requestPod: async () => ({ status: 404 }) })(owner), false);
});

test('FS-POD-2 a master recovers a stale lock only after Kubernetes confirms its owner is gone', async () => {
  const dir = await tempProject();
  const root = path.join(dir, 'src');
  await fs.mkdir(path.join(root, '.redkern-splitter'), { recursive: true });
  const lockPath = path.join(root, '.redkern-splitter/lock');
  await fs.writeFile(lockPath, JSON.stringify({ host: 'splitter-0', token: 'old', podName: 'splitter-0', podNamespace: 'flows', podUid: 'uid-old' }));
  const old = new Date(Date.now() - 120_000);
  await fs.utimes(lockPath, old, old);
  const recovered = [];
  const master = new SplitLock(new FsOps(root), {
    host: 'splitter-1',
    podIdentity: { podName: 'splitter-1', podNamespace: 'flows', podUid: 'uid-new' },
    staleMs: 60_000,
    refreshMs: 10_000,
    canRecoverStale: async (owner) => owner.podUid === 'uid-old',
    onEvent: (event) => recovered.push(event)
  });
  assert.equal(await master.acquire(), true);
  assert.equal(master.requiresRescan, true);
  assert.equal(JSON.parse(await fs.readFile(lockPath, 'utf8')).podUid, 'uid-new');
  assert.ok(recovered.some((event) => event.event === 'stale-lock-recovered' && event.previousPod === 'splitter-0'));
  assert.equal(await master.release(), true);
  master.stopRefresh();
});

async function booted(flows = small(), options = {}) {
  const dir = await tempProject();
  const { engine } = makeEngine(dir, options);
  const status = await engine.enqueue({ flows, rev: 'r0', boot: true });
  assert.equal(status.lastError, null);
  return { dir, src: path.join(dir, 'src'), engine, flows };
}

async function readAudit(src) {
  const text = await fs.readFile(path.join(src, '.redkern-splitter/audit.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function quiet(fn) {
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try { return await fn(); } finally { console.log = log; console.error = err; }
}

test('FS-SPL-2 tab properties that Node-RED does not diff (info, locked, label case) still reach src/', async () => {
  const { src, engine, flows } = await booted();
  const next = clone(flows);
  const tab = next.find((n) => n.type === 'tab');
  tab.info = 'Owner: CRM team';
  tab.locked = true;
  const status = await engine.enqueue({ flows: next, rev: 'r1', type: 'flows', diffIds: [] });
  assert.ok(status.lastPass.written >= 1);
  const all = await snapshot(src);
  assert.ok([...all.values()].includes('Owner: CRM team'));
  assert.ok([...all.entries()].some(([rel, text]) => rel.endsWith('.json') && text.includes('"locked": true')));
});

test('FS-PERF-3 src/ removed while running (git clean, checkout): the next pass recreates it', async () => {
  const { src, engine, flows } = await booted();
  await fs.rm(src, { recursive: true, force: true });
  const next = clone(flows);
  next.find((n) => n.type === 'function').func = 'return "after rm";';
  const status = await engine.enqueue({ flows: next, rev: 'r1', type: 'full', full: true });
  assert.equal(status.state, 'complete', JSON.stringify(status.lastError));
  assert.ok([...(await snapshot(src)).values()].includes('return "after rm";'));
  // And a removed tab folder alone.
  const tabDir = (await listFiles(src)).find((rel) => rel.endsWith('.js')).split('/').slice(0, 2).join('/');
  await fs.rm(path.join(src, tabDir), { recursive: true, force: true });
  const again = clone(next);
  again.find((n) => n.type === 'function').func = 'return "after rm dir";';
  const fn = again.find((n) => n.type === 'function');
  const st2 = await engine.enqueue({ flows: again, rev: 'r2', type: 'nodes', diffIds: [fn.id] });
  assert.equal(st2.state, 'complete', JSON.stringify(st2.lastError));
  assert.ok([...(await snapshot(src)).values()].includes('return "after rm dir";'));
});

test('FS-POD-2 stale lock blocks writers until an operator clears it', async () => {
  const dir = await tempProject();
  const root = path.join(dir, 'src');
  await fs.mkdir(path.join(root, '.redkern-splitter'), { recursive: true });
  const lockPath = path.join(root, '.redkern-splitter/lock');
  await fs.writeFile(lockPath, '{"host":"dead","token":"x"}\n');
  const old = new Date(Date.now() - 120_000);
  await fs.utimes(lockPath, old, old);
  const B = new SplitLock(new FsOps(root), { host: 'B', staleMs: 60_000, refreshMs: 1e9 });
  const C = new SplitLock(new FsOps(root), { host: 'C', staleMs: 60_000, refreshMs: 1e9 });
  assert.equal(await C.acquire(), false);
  assert.equal(await B.acquire(), false);
  assert.equal(JSON.parse(await fs.readFile(lockPath, 'utf8')).host, 'dead');
  await fs.unlink(lockPath);
  assert.equal(await B.acquire(), true);
  assert.equal(B.requiresRescan, true);
  assert.equal(JSON.parse(await fs.readFile(lockPath, 'utf8')).host, 'B');
  const D = new SplitLock(new FsOps(root), { host: 'D', staleMs: 60_000, refreshMs: 1e9 });
  assert.equal(await D.acquire(), false);
  assert.equal(await B.fence(), true);
  assert.equal(await B.release(), true);
  assert.equal(await D.acquire(), true);
  assert.equal(await D.release(), true);
  const left = await fs.readdir(path.join(root, '.redkern-splitter'));
  assert.deepEqual(left.filter((name) => name !== '.gitignore'), []);
  B.stopRefresh(); C.stopRefresh(); D.stopRefresh();
});

test('FS-POD-1 a lock is never visible half-written', async () => {
  const dir = await tempProject();
  const root = path.join(dir, 'src');
  const A = new SplitLock(new FsOps(root), { host: 'A', staleMs: 60_000, refreshMs: 1e9 });
  const fsB = new FsOps(root);
  const B = new SplitLock(fsB, { host: 'B', staleMs: 60_000, refreshMs: 1e9 });
  const results = await Promise.all([A.acquire(), B.acquire(), A.acquire()]);
  assert.equal(results.filter(Boolean).length >= 1, true);
  const lock = JSON.parse(await fs.readFile(path.join(root, '.redkern-splitter/lock'), 'utf8'));
  assert.ok(['A', 'B'].includes(lock.host));
  assert.equal(A.held && B.held, false);
  A.stopRefresh(); B.stopRefresh();
});

test('FS-POD-2 FS-POD-4 a paused owner is not replaced; recovery follows explicit cleanup', async () => {
  const dir = await tempProject();
  const root = path.join(dir, 'src');
  const A = new SplitLock(new FsOps(root), { host: 'A', staleMs: 60_000, refreshMs: 1e9 });
  assert.equal(await A.acquire(), true);
  const B = new SplitLock(new FsOps(root), { host: 'B', staleMs: 60_000, refreshMs: 1e9, now: () => Date.now() + 61_000 });
  assert.equal(await B.acquire(), false);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, '.redkern-splitter/lock'), 'utf8')).host, 'A');
  assert.equal(await A.refresh(), true);
  assert.equal(await A.fence(), true);
  assert.equal(await A.release(), true);
  assert.equal(await B.acquire(), true);
  assert.equal(B.requiresRescan, true);
  assert.equal(await B.release(), true);
  A.stopRefresh(); B.stopRefresh();
});

test('FS-POD-1 no write is still in flight when the lock is released after a failure', async () => {
  const { src, engine, flows } = await booted(makeFlows({ tabs: 2, nodesPerTab: 2, functionsPerTab: 1, configs: 0 }), { settings: { retryOnError: false } });
  const lockPath = path.join(src, '.redkern-splitter/lock');
  const write = engine.fsx.writeAtomic.bind(engine.fsx);
  let n = 0;
  let lateWriteSawLock = null;
  engine.fsx.writeAtomic = async (rel, content) => {
    n += 1;
    if (n === 1) throw Object.assign(new Error('EIO simulated'), { code: 'EIO' });
    if (n === 2) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      lateWriteSawLock = await fs.stat(lockPath).then(() => true, () => false);
    }
    return write(rel, content);
  };
  const next = clone(flows);
  const fns = next.filter((x) => x.type === 'function');
  for (const fn of fns) fn.func += '//x';
  const status = await engine.enqueue({ flows: next, rev: 'r1', type: 'nodes', diffIds: fns.map((fn) => fn.id) });
  assert.equal(status.lastError.code, 'EIO');
  assert.equal(lateWriteSawLock, true);
});

test('FS-AUD-1 FS-AUD-2 an audit append that fails is retried; the deploy record is not lost', async () => {
  const { src, engine, flows } = await booted();
  const append = engine.audit.append.bind(engine.audit);
  let fail = 1;
  engine.audit.append = async (record) => {
    if (fail > 0 && record.event === 'deploy') { fail -= 1; throw Object.assign(new Error('EIO simulated'), { code: 'EIO' }); }
    return append(record);
  };
  engine.queue.retryDelay = 20;
  const next = clone(flows);
  const fn = next.find((n) => n.type === 'function');
  fn.func = 'return "audited";';
  await engine.enqueue({ flows: next, rev: 'r1', type: 'nodes', diffIds: [fn.id], user: 'alice' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await engine.waitIdle();
  const audit = await readAudit(src);
  const deploy = audit.find((r) => r.event === 'deploy' && r.flowsRev === 'r1');
  assert.ok(deploy, JSON.stringify(audit.map((r) => r.event)));
  assert.equal(deploy.user, 'alice');
});

test('FS-PRJ-1 switching project while a pass runs never writes into the new project', async () => {
  const a = await tempProject();
  const b = await tempProject();
  const flowsA = small();
  const { engine } = makeEngine(a);
  const write = engine.fsx.writeAtomic.bind(engine.fsx);
  engine.fsx.writeAtomic = async (rel, content) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return write(rel, content);
  };
  const first = engine.enqueue({ flows: flowsA, rev: 'a1', boot: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await engine.setProject({ dir: b, flowFile: 'flows.json', project: 'b', config: { destinationFolder: 'src', fileFormat: 'json', extractCode: true } });
  await first;
  assert.deepEqual(await listFiles(path.join(b, 'src')), []);
  // Project A keeps no lock behind.
  await assert.rejects(fs.access(path.join(a, 'src/.redkern-splitter/lock')));
  await engine.close();
});

test('FS-POD-3 a pass never writes flows older than the shared flow file', async () => {
  const { dir, src, flows } = await booted();
  const flowFile = path.join(dir, 'flows.json');
  const older = clone(flows);
  older.find((n) => n.type === 'function').func = 'return "older";';
  await fs.writeFile(flowFile, JSON.stringify(older));
  let stat = await fs.stat(flowFile);
  const staleRequest = { flows: older, rev: 'r-old', type: 'full', full: true, flowsStamp: { mtimeMs: stat.mtimeMs, size: stat.size } };
  // Another pod saves a newer deploy to the shared flow file and splits it.
  const newer = clone(flows);
  newer.find((n) => n.type === 'function').func = 'return "newer one";';
  await new Promise((resolve) => setTimeout(resolve, 20));
  await fs.writeFile(flowFile, JSON.stringify(newer));
  stat = await fs.stat(flowFile);
  const { engine: fresh } = makeEngine(dir, { host: 'pod-fresh' });
  await fresh.enqueue({ flows: newer, rev: 'r-new', type: 'full', full: true, flowsStamp: { mtimeMs: stat.mtimeMs, size: stat.size } });
  // The slow pod only now gets to write its older flows.
  const { engine: stale } = makeEngine(dir, { host: 'pod-stale' });
  const status = await stale.enqueue(staleRequest);
  assert.equal(status.lastPass.type, 'skipped');
  const values = [...(await snapshot(src)).values()];
  assert.ok(values.includes('return "newer one";'));
  assert.ok(!values.includes('return "older";'));
  assert.ok((await readAudit(src)).some((r) => r.event === 'stale-pass-skipped'));
  await stale.close();
  await fresh.close();
});

test('FS-DRIFT-1 a pod that runs older flows does not report the newer pod writes as drift', async () => {
  const { dir, src, flows, engine: a } = await booted();
  const { engine: b } = makeEngine(dir, { host: 'pod-b' });
  await b.enqueue({ flows: clone(flows), rev: 'r0', boot: true });
  const next = clone(flows);
  const fn = next.find((n) => n.type === 'function');
  fn.func = 'return 2;';
  await a.enqueue({ flows: next, rev: 'r1', type: 'nodes', diffIds: [fn.id] });
  const { drift } = await b.rescan();
  assert.deepEqual(drift, []);
  assert.ok(!(await readAudit(src)).some((r) => r.event === 'drift'));
  // And with overwrite, pod-b (not the authority for this manifest) changes nothing.
  b.settings.onDrift = 'overwrite';
  b.lastRequest = { flows: clone(flows), rev: 'r0', type: 'full' };
  await fs.writeFile(path.join(src, (await listFiles(src)).find((r) => r.endsWith('.js'))), 'tampered');
  await b.rescan();
  await b.waitIdle();
  assert.ok([...(await snapshot(src)).values()].includes('tampered'));
  await b.close();
});

test('FS-SPL-5 a new unit that takes over the path of a removed one keeps its file', async () => {
  const flowsA = [{ id: 'abcdef0011111111', type: 'mqtt-broker', name: 'broker' }];
  const { src, engine } = await booted(flowsA);
  const flowsB = [{ id: 'abcdef0022222222', type: 'mqtt-broker', name: 'broker' }];
  await engine.enqueue({ flows: flowsB, rev: 'r1', type: 'flows', diffIds: ['abcdef0011111111', 'abcdef0022222222'] });
  const files = await listFiles(path.join(src, 'config-nodes'));
  assert.equal(files.length, 1);
  assert.match(await fs.readFile(path.join(src, 'config-nodes', files[0]), 'utf8'), /abcdef0022222222/);
  const { drift } = await engine.rescan();
  assert.deepEqual(drift, []);
});

test('FS-DRIFT-2 a stray file in a tab folder is removed even when the tab is renamed in the same deploy', async () => {
  const { src, engine, flows } = await booted();
  const tabDir = (await listFiles(src)).find((rel) => rel.endsWith('.js')).split('/').slice(0, 2).join('/');
  await fs.writeFile(path.join(src, tabDir, 'evil.js'), 'stray');
  await engine.rescan();
  const next = clone(flows);
  const tabId = JSON.parse(await fs.readFile(path.join(src, `${tabDir}.json`), 'utf8'))[0].id;
  const tab = next.find((n) => n.id === tabId);
  tab.label = 'Renamed';
  await engine.enqueue({ flows: next, rev: 'r1', type: 'flows', diffIds: [tab.id] });
  assert.ok(!(await listFiles(src)).some((rel) => rel.endsWith('/evil.js')));
  assert.deepEqual((await engine.rescan()).drift, []);
});

test('FS-CLI-2 nodes without a unique string ID make verify fail and are audited', async () => {
  const flows = [{ id: 't1aaaaaaaaaaaaaa', type: 'tab', label: 'T' }, { id: 7, type: 'debug', z: 't1aaaaaaaaaaaaaa' }, null];
  const result = compareFlows([flows[0]], flows);
  assert.equal(result.equal, false);
  assert.equal(result.invalid, 2);
  const { src } = await booted(flows);
  assert.ok((await readAudit(src)).some((r) => r.event === 'invalid-nodes'));
});

test('FS-CLI-1 roundtrip keeps "__proto__" keys and strings with lone surrogates', () => {
  const flows = [
    { id: 't1aaaaaaaaaaaaaa', type: 'tab', label: 'T' },
    JSON.parse('{"id":"f1aaaaaaaaaaaaaa","type":"function","z":"t1aaaaaaaaaaaaaa","func":"return \\"\\ud800\\";","__proto__":{"x":1}}')
  ];
  const index = indexFlows(flows);
  const bases = unitBases(index.units);
  const files = new Map();
  for (const [key, unit] of index.units) for (const [rel, content] of renderUnit(unit, bases.get(key))) files.set(rel, content);
  const scan = new Map([...files].map(([rel, content]) => [rel, { content: Buffer.from(content, 'utf8').toString('utf8'), sha: sha256(content) }]));
  const built = assemble(scan).flows;
  const fn = built.find((n) => n.id === 'f1aaaaaaaaaaaaaa');
  assert.equal(fn.func, 'return "\ud800";');
  assert.ok(Object.hasOwn(fn, '__proto__'));
  assert.equal(compareFlows(built, flows).equal, true);
});

test('FS-SEC-3 safeError strips absolute paths only', () => {
  assert.equal(safeError(new Error("ENOENT: open '/data/p/src/tabs/a.json'")).message, "ENOENT: open 'a.json'");
  assert.equal(safeError(new Error('bad file src/tabs/a.json')).message, 'bad file src/tabs/a.json');
});

test('FS-CLI-3 CLI exit codes: unreadable flows.json and missing src/ are errors (2); a held lock ends the migrate', async () => {
  const { dir } = await booted();
  assert.equal(await quiet(() => main(['verify', '--project', dir])), 2);
  assert.equal(await quiet(() => main(['hash', '--project', path.join(dir, 'nope')])), 2);
  const holder = new SplitLock(new FsOps(path.join(dir, 'src')), { host: 'other', staleMs: 60_000, refreshMs: 1e9 });
  await holder.acquire();
  await fs.writeFile(path.join(dir, 'flows.json'), JSON.stringify(small().map((n) => (n.type === 'function' ? { ...n, func: 'changed' } : n))));
  const { Splitter } = require('../../lib/engine.js');
  const engine = new Splitter({ host: 'cli', log: { error() {}, warn() {}, info() {}, debug() {} }, generator: 't', settings: { retryOnError: false, lockWaitMs: 300 } });
  await engine.setProject({ dir, flowFile: 'flows.json', project: null, config: { destinationFolder: 'src', fileFormat: 'json', extractCode: true } });
  engine.queue.retryDelay = 50;
  const status = await engine.enqueue({ flows: JSON.parse(await fs.readFile(path.join(dir, 'flows.json'), 'utf8')), type: 'full', full: true });
  assert.equal(status.lastError.code, 'LOCK_WAIT_EXCEEDED');
  await engine.close();
  holder.stopRefresh();
});

test('FS-SPL-5 a tab renamed with a full deploy is one folder rename, not delete plus add', async () => {
  const { engine, flows } = await booted();
  const next = clone(flows);
  next.find((n) => n.type === 'tab').label = 'Renamed with full deploy';
  const status = await engine.enqueue({ flows: next, rev: 'r1', type: 'full', full: true });
  assert.equal(status.lastPass.renamed, 1);
  assert.equal(status.lastPass.written, 1);
});
