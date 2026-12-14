'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { makeFlows, tempProject, makeEngine, clone, snapshot, listFiles } = require('../helpers/fixture.js');
const { SplitLock } = require('../../lib/lock.js');
const { FsOps } = require('../../lib/fsops.js');
const { AuditLog } = require('../../lib/audit.js');

const small = () => makeFlows({ tabs: 4, nodesPerTab: 6, functionsPerTab: 2, configs: 2, subflows: 1 });

async function booted(flows = small(), options = {}) {
  const dir = await tempProject();
  const { engine, log } = makeEngine(dir, options);
  const status = await engine.enqueue({ flows, rev: 'r0', boot: true });
  assert.equal(status.lastError, null);
  return { dir, src: path.join(dir, 'src'), engine, log, flows };
}

function changedFiles(before, after) {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((k) => before.get(k) !== after.get(k)).sort();
}

async function readAudit(src) {
  const text = await fs.readFile(path.join(src, '.redkern-splitter/audit.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('FS-SPL-1 FS-SPL-2 FS-FMT-10 FS-AUD-1 deploy without changes touches nothing, not even manifest or audit', async () => {
  const { src, engine, flows } = await booted();
  const before = await snapshot(src);
  for (const type of ['flows', 'nodes']) await engine.enqueue({ flows: clone(flows), rev: 'r1', type, diffIds: [] });
  await engine.enqueue({ flows: clone(flows), rev: 'r1', type: 'full', full: true });
  assert.deepEqual(changedFiles(before, await snapshot(src)), []);
  assert.equal(engine.getStatus().lastPass.written, 0);
});

test('FS-SPL-2 moving one node (invisible to the deploy diff) rewrites its tab file only', async () => {
  const { src, engine, flows } = await booted();
  const before = await snapshot(src);
  const next = clone(flows);
  const node = next.find((n) => n.type === 'change');
  node.x += 40;
  const status = await engine.enqueue({ flows: next, rev: 'r1', type: 'flows', diffIds: [] });
  const changed = changedFiles(before, await snapshot(src));
  const content = changed.filter((rel) => !rel.startsWith('.redkern-splitter/'));
  assert.equal(content.length, 1);
  assert.match(content[0], /^tabs\/[^/]+\.json$/);
  assert.equal(status.lastPass.written, 1);
});

test('FS-PRJ-5 optional position suppression survives edits, full deploys and restarts', async () => {
  const options = { config: { ignorePositionChanges: true, collapseMetadataDiff: true } };
  const { dir, src, engine, flows } = await booted(small(), options);
  const before = await snapshot(src);
  const next = clone(flows);
  const node = next.find((n) => n.type === 'change');
  const oldX = node.x;
  node.x += 40;
  await engine.enqueue({ flows: next, rev: 'r1', type: 'flows', diffIds: [] });
  assert.deepEqual(changedFiles(before, await snapshot(src)), []);
  await engine.enqueue({ flows: next, rev: 'r2', type: 'full', full: true });
  assert.deepEqual(changedFiles(before, await snapshot(src)), []);
  node.name = 'Edited';
  await engine.enqueue({ flows: next, rev: 'r3', type: 'nodes', diffIds: [node.id] });
  let tab = [...(await snapshot(src)).entries()].find(([rel, text]) => /^tabs\/[^/]+\.json$/.test(rel) && text.includes(node.id));
  assert.equal(JSON.parse(tab[1]).find((n) => n.id === node.id).x, oldX);
  await engine.close();
  const restarted = makeEngine(dir, options).engine;
  const snapshotBeforeRestart = await snapshot(src);
  await restarted.enqueue({ flows: next, rev: 'r3', boot: true });
  assert.deepEqual(changedFiles(snapshotBeforeRestart, await snapshot(src)), []);
  node.name = 'Edited again';
  node.y += 60;
  await restarted.enqueue({ flows: next, rev: 'r4', type: 'nodes', diffIds: [node.id] });
  tab = [...(await snapshot(src)).entries()].find(([rel, text]) => /^tabs\/[^/]+\.json$/.test(rel) && text.includes(node.id));
  assert.equal(JSON.parse(tab[1]).find((n) => n.id === node.id).x, oldX);
  assert.notEqual(JSON.parse(tab[1]).find((n) => n.id === node.id).y, node.y);
  assert.match(await fs.readFile(path.join(dir, '.gitattributes'), 'utf8'), /gitlab-generated/);
  await restarted.close();
  const normal = makeEngine(dir).engine;
  await normal.enqueue({ flows: next, rev: 'r4', boot: true });
  tab = [...(await snapshot(src)).entries()].find(([rel, text]) => /^tabs\/[^/]+\.json$/.test(rel) && text.includes(node.id));
  assert.equal(JSON.parse(tab[1]).find((n) => n.id === node.id).x, node.x);
  assert.doesNotMatch(await fs.readFile(path.join(dir, '.gitattributes'), 'utf8'), /redkern-splitter metadata diff/);
  await normal.close();
});

test('FS-PRJ-5 position suppression preserves existing positions when nodes move across tabs and records new nodes', async () => {
  const { src, engine, flows } = await booted(small(), { config: { ignorePositionChanges: true } });
  const next = clone(flows);
  const node = next.find((n) => n.type === 'change');
  const oldX = node.x;
  node.x += 50;
  node.z = next.filter((n) => n.type === 'tab').find((tab) => tab.id !== node.z).id;
  const added = { id: 'new-node', type: 'debug', z: node.z, x: 700, y: 800, wires: [] };
  next.push(added);
  await engine.enqueue({ flows: next, rev: 'r1', type: 'nodes', diffIds: [node.id, added.id] });
  const files = await snapshot(src);
  const target = [...files.entries()].find(([rel, text]) => /^tabs\/[^/]+\.json$/.test(rel) && text.includes('"new-node"'));
  const nodes = JSON.parse(target[1]);
  assert.equal(nodes.find((n) => n.id === node.id).x, oldX);
  assert.equal(nodes.find((n) => n.id === added.id).x, 700);
  await engine.close();
});

test('FS-SPL-3 editing one function changes only its .js (plus manifest and audit)', async () => {
  const { src, engine, flows } = await booted();
  const before = await snapshot(src);
  const next = clone(flows);
  const fn = next.find((n) => n.type === 'function' && n.name === 'Calc bonus 1');
  fn.func += '\n// changed';
  await engine.enqueue({ flows: next, rev: 'r1', type: 'nodes', diffIds: [fn.id] });
  const changed = changedFiles(before, await snapshot(src));
  assert.equal(changed.length, 3, changed.join());
  assert.ok(changed.some((rel) => /\/calc-bonus-1--[0-9a-f]+\.js$/.test(rel)));
  assert.ok(changed.includes('.redkern-splitter/manifest.json'));
  assert.ok(changed.includes('.redkern-splitter/audit.jsonl'));
});

test('FS-SPL-5 renaming a tab changes only its own file and folder; FS-FMT-3 reorder changes only tabs-order.json', async () => {
  const { src, engine, flows } = await booted();
  const before = await snapshot(src);
  const next = clone(flows);
  const tab = next.find((n) => n.type === 'tab');
  tab.label = 'Нова назва';
  const status = await engine.enqueue({ flows: next, rev: 'r1', type: 'flows', diffIds: [tab.id] });
  assert.equal(status.lastPass.renamed, 1);
  const after = await snapshot(src);
  const changed = changedFiles(before, after).filter((rel) => !rel.startsWith('.redkern-splitter/'));
  const oldBase = [...before.keys()].find((k) => k.startsWith('tabs/') && k.endsWith('.json') && before.get(k).includes(tab.id) && JSON.parse(before.get(k))[0].id === tab.id).slice(0, -5);
  for (const rel of changed) assert.ok(rel.startsWith(oldBase) || rel.startsWith('tabs/nova-nazva--'), rel);
  const files = await listFiles(src);
  assert.ok(!files.some((rel) => rel.startsWith(`${oldBase}/`)));

  const tabs = next.filter((n) => n.type === 'tab');
  const reordered = [...tabs.reverse(), ...next.filter((n) => n.type !== 'tab')];
  const mid = await snapshot(src);
  await engine.enqueue({ flows: reordered, rev: 'r2', type: 'flows', diffIds: [] });
  assert.deepEqual(changedFiles(mid, await snapshot(src)).filter((rel) => !rel.startsWith('.redkern-splitter/')), ['tabs-order.json']);
});

test('FS-SPL-5 deleting a tab removes its file and folder', async () => {
  const { src, engine, flows } = await booted();
  const tab = flows.find((n) => n.type === 'tab');
  const next = flows.filter((n) => n.id !== tab.id && n.z !== tab.id);
  const removedIds = flows.filter((n) => n.id === tab.id || n.z === tab.id).map((n) => n.id);
  await engine.enqueue({ flows: next, rev: 'r1', type: 'flows', diffIds: removedIds });
  const files = await listFiles(src);
  assert.ok(!files.some((rel) => rel.includes(tab.id.slice(0, 8))), files.join());
  const dirs = await fs.readdir(path.join(src, 'tabs'));
  assert.equal(dirs.length, 6); // 3 tabs: file + folder each
});

test('FS-SPL-4 a burst of deploys gives one running and one merged pending pass', async () => {
  const { engine, flows, src } = await booted();
  let passes = 0;
  const original = engine.pass.bind(engine);
  engine.pass = async (req) => { passes += 1; return original(req); };
  const versions = [];
  for (let i = 0; i < 6; i += 1) {
    const next = clone(flows);
    next.find((n) => n.type === 'function').func = `return ${i};`;
    versions.push(next);
  }
  const waits = versions.map((v, i) => engine.enqueue({ flows: v, rev: `r${i}`, type: 'nodes', diffIds: [v.find((n) => n.type === 'function').id] }));
  await Promise.all(waits);
  assert.ok(passes <= 2, `passes=${passes}`);
  const all = await snapshot(src);
  assert.ok([...all.values()].some((content) => content === 'return 5;'));
});

test('FS-BOOT-1 FS-BOOT-3 FS-POD-3 three pods starting on an up-to-date volume write nothing', async () => {
  const { dir, src, flows } = await booted();
  const before = await snapshot(src);
  const pods = ['pod-a', 'pod-b', 'pod-c'].map((host) => makeEngine(dir, { host }).engine);
  const statuses = await Promise.all(pods.map((engine) => engine.enqueue({ flows: clone(flows), rev: 'r0', boot: true })));
  for (const status of statuses) {
    assert.equal(status.state, 'complete');
    assert.equal(status.lastPass.ops.src.write, 0);
    assert.equal(status.lastPass.ops.src.rename, 0);
  }
  assert.deepEqual(changedFiles(before, await snapshot(src)), []);
  // FS-BOOT-3: startup never restores flows.json from src/.
  await assert.rejects(fs.access(path.join(dir, 'flows.json')));
});

test('FS-BOOT-2 flows.json newer than the manifest triggers a full pass at startup', async () => {
  const { dir, src, flows } = await booted();
  const next = clone(flows);
  next.find((n) => n.type === 'function').func = 'return "via admin api";';
  const { engine } = makeEngine(dir, { host: 'pod-b' });
  const status = await engine.enqueue({ flows: next, rev: 'r9', boot: true });
  assert.equal(status.lastPass.written, 1);
  const all = await snapshot(src);
  assert.ok([...all.values()].includes('return "via admin api";'));
});

test('FS-DRIFT-1 FS-DRIFT-2 report: drift is detected at startup, logged, audited, kept until the next deploy', async () => {
  const { dir, src, flows } = await booted();
  const target = (await listFiles(src)).find((rel) => rel.endsWith('.js'));
  await fs.writeFile(path.join(src, target), 'tampered');
  await fs.writeFile(path.join(src, 'tabs', 'extra--deadbeef.json'), '[]\n');
  const { engine, log } = makeEngine(dir, { host: 'pod-b' });
  const status = await engine.enqueue({ flows: clone(flows), rev: 'r0', boot: true });
  assert.equal(status.state, 'drift');
  assert.deepEqual(status.drift.map((d) => d.path).sort(), [target, 'tabs/extra--deadbeef.json'].sort());
  assert.ok(log.lines.some((line) => line.level === 'error' && line.message.includes(target)));
  assert.equal(await fs.readFile(path.join(src, target), 'utf8'), 'tampered');
  const audit = await readAudit(src);
  const driftRecord = audit.find((r) => r.event === 'drift');
  assert.ok(driftRecord && driftRecord.paths.length === 2);
  // A second pod starting does not duplicate the drift record.
  await makeEngine(dir, { host: 'pod-c' }).engine.enqueue({ flows: clone(flows), rev: 'r0', boot: true });
  assert.equal((await readAudit(src)).filter((r) => r.event === 'drift').length, 1);
  // Next deploy restores the runtime state.
  const restored = await engine.enqueue({ flows: clone(flows), rev: 'r1', type: 'flows', diffIds: [] });
  assert.equal(restored.state, 'complete');
  assert.notEqual(await fs.readFile(path.join(src, target), 'utf8'), 'tampered');
  assert.ok(!(await listFiles(src)).includes('tabs/extra--deadbeef.json'));
});

test('FS-DRIFT-2 overwrite: drift is rewritten right away', async () => {
  const { dir, src, flows } = await booted();
  const target = (await listFiles(src)).find((rel) => rel.endsWith('.js'));
  const original = await fs.readFile(path.join(src, target), 'utf8');
  await fs.writeFile(path.join(src, target), 'tampered');
  const { engine } = makeEngine(dir, { host: 'pod-b', settings: { onDrift: 'overwrite' } });
  const status = await engine.enqueue({ flows: clone(flows), rev: 'r0', boot: true });
  assert.equal(status.state, 'complete');
  assert.equal(await fs.readFile(path.join(src, target), 'utf8'), original);
});

test('FS-DRIFT-3 rescan finds drift made while running', async () => {
  const { src, engine } = await booted();
  const target = (await listFiles(src)).find((rel) => rel.endsWith('.js'));
  await fs.writeFile(path.join(src, target), 'manual');
  const { drift } = await engine.rescan();
  assert.deepEqual(drift, [{ path: target, kind: 'modified' }]);
  await engine.waitIdle();
  assert.equal(engine.getStatus().state, 'drift');
  assert.ok((await readAudit(src)).some((r) => r.event === 'drift' && r.origin === 'verify'));
});

test('FS-POD-1 FS-POD-2 stale locks fail closed until manually cleared', async () => {
  const dir = await tempProject();
  const fsx = new FsOps(path.join(dir, 'src'));
  let clock = 1_000_000;
  const events = [];
  const a = new SplitLock(fsx, { host: 'a', staleMs: 60_000, refreshMs: 10_000, now: () => clock, onEvent: (e) => events.push(e) });
  const b = new SplitLock(fsx, { host: 'b', staleMs: 60_000, refreshMs: 10_000, now: () => clock, onEvent: (e) => events.push(e) });
  assert.equal(await a.acquire(), true);
  assert.equal(await b.acquire(), false);
  const content = JSON.parse(await fs.readFile(path.join(dir, 'src/.redkern-splitter/lock'), 'utf8'));
  assert.equal(content.host, 'a');
  clock += 50_000;
  assert.equal(await a.refresh(), true);
  clock += 50_000;
  assert.equal(await b.acquire(), false, 'refreshed lock is not stale');
  clock += 61_000;
  assert.equal(await b.acquire(), false, 'a stale lock is never taken over automatically');
  assert.equal(await b.acquire(), false, 'retries do not create repeated stale-lock events');
  assert.equal(b.lastOwner.stale, true);
  assert.equal(events.filter((e) => e.event === 'stale-lock-blocked').length, 1);
  assert.equal(await a.fence(), true, 'the original owner remains the only writer');
  a.stopRefresh();
  await fs.unlink(path.join(dir, 'src/.redkern-splitter/lock'));
  assert.equal(await b.acquire(), true, 'a writer can acquire after operator-confirmed cleanup');
  assert.equal(b.requiresRescan, true, 'recovery requires a fresh src scan');
  assert.equal(await a.fence(), false);
  assert.equal(await a.release(), false);
  assert.equal(await b.release(), true);
  a.stopRefresh(); b.stopRefresh();
});

test('FS-POD-2 recovered stale lock rescans src before the master writes', async () => {
  const { src, engine, flows } = await booted();
  const lockPath = path.join(src, '.redkern-splitter/lock');
  await fs.writeFile(lockPath, JSON.stringify({ host: 'old-master', token: 'dead-token', podName: 'old-master', podNamespace: 'flows', podUid: 'dead-uid' }));
  const staleAt = new Date(Date.now() - 120_000);
  await fs.utimes(lockPath, staleAt, staleAt);
  engine.lock.canRecoverStale = async (owner) => owner.podUid === 'dead-uid';
  let rescans = 0;
  const loadFromDisk = engine.loadFromDisk.bind(engine);
  engine.loadFromDisk = async (options) => {
    if (options?.origin === 'rescan') rescans += 1;
    return loadFromDisk(options);
  };

  const next = clone(flows);
  next.find((node) => node.type === 'function').func = 'return "master recovery";';
  const status = await engine.enqueue({ flows: next, rev: 'recovered', type: 'full', full: true });
  assert.equal(status.state, 'complete', JSON.stringify(status.lastError));
  assert.equal(rescans, 1);
  assert.ok([...(await snapshot(src)).values()].includes('return "master recovery";'));
  const records = (await fs.readFile(path.join(src, '.redkern-splitter/audit.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(records.some((record) => record.event === 'stale-lock-recovered'));
  await engine.close();
});

test('FS-POD-4 a pod that lost its lock after a pause writes no file', async () => {
  const { dir, src, engine, flows } = await booted();
  const before = await snapshot(src);
  const thief = new SplitLock(new FsOps(src), { host: 'thief', staleMs: 60_000, refreshMs: 10_000, now: () => Date.now() + 3_600_000 });
  const lockPath = path.join(src, '.redkern-splitter/lock');
  const acquire = engine.lock.acquire.bind(engine.lock);
  engine.lock.acquire = async () => {
    const ok = await acquire();
    await fs.unlink(lockPath); // operator confirms cleanup after the old owner is stopped
    assert.equal(await thief.acquire(), true);
    return ok;
  };
  const next = clone(flows);
  next.find((n) => n.type === 'function').func = 'return "after pause";';
  engine.enqueue({ flows: next, rev: 'r1', type: 'nodes', diffIds: [next.find((n) => n.type === 'function').id] });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await engine.close();
  await thief.release();
  const after = await snapshot(src);
  const changed = changedFiles(before, after).filter((rel) => rel !== '.redkern-splitter/lock');
  assert.deepEqual(changed, []);
  assert.equal(engine.getStatus().lastError.code, 'LOCK_LOST');
  thief.stopRefresh();
  void dir;
});

test('FS-POD-3 a pod without the lock waits and retries; nothing is lost', async () => {
  const { src, engine, flows } = await booted();
  const holder = new SplitLock(new FsOps(src), { host: 'other', staleMs: 60_000, refreshMs: 10_000 });
  assert.equal(await holder.acquire(), true);
  const next = clone(flows);
  next.find((n) => n.type === 'function').func = 'return "queued";';
  const done = engine.enqueue({ flows: next, rev: 'r1', type: 'nodes', diffIds: [next.find((n) => n.type === 'function').id] });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(engine.getStatus().state, 'waiting-lock');
  await holder.release();
  await done;
  assert.ok([...(await snapshot(src)).values()].includes('return "queued";'));
});

test('FS-FMT-7 writes are atomic: tmp file + rename, leftovers are cleaned', async () => {
  const { src, engine, flows } = await booted();
  await fs.writeFile(path.join(src, 'tabs', '.rks-tmp-deadbeef0000'), 'half');
  const { engine: second } = makeEngine(path.dirname(src), { host: 'pod-b' });
  const next = clone(flows);
  next.find((n) => n.type === 'change').x += 1;
  await second.enqueue({ flows: next, rev: 'r1', boot: true });
  const files = await listFiles(src);
  assert.ok(!files.some((rel) => rel.includes('.rks-tmp-')));
  void engine;
});

test('FS-PRJ-4 .gitattributes gets the flows.json line once', async () => {
  const { dir, engine, flows } = await booted();
  const text = await fs.readFile(path.join(dir, '.gitattributes'), 'utf8');
  assert.equal(text, 'flows.json -diff linguist-generated=true\n');
  const next = clone(flows);
  next.find((n) => n.type === 'change').x += 1;
  await engine.enqueue({ flows: next, rev: 'r1', type: 'flows', diffIds: [] });
  assert.equal(await fs.readFile(path.join(dir, '.gitattributes'), 'utf8'), text);
});

test('FS-AUD-1 FS-AUD-4 audit records carry user, deploy type, units, files and state hashes', async () => {
  const { src, engine, flows } = await booted();
  const next = clone(flows);
  const fn = next.find((n) => n.type === 'function');
  fn.func = 'return 42;';
  await engine.enqueue({ flows: next, rev: 'r1', type: 'nodes', diffIds: [fn.id], user: 'alice' });
  const audit = await readAudit(src);
  const last = audit[audit.length - 1];
  assert.equal(last.event, 'deploy');
  assert.equal(last.user, 'alice');
  assert.equal(last.deployType, 'nodes');
  assert.equal(last.flowsRev, 'r1');
  assert.equal(last.units.length, 1);
  assert.equal(last.written.length, 1);
  assert.match(last.sha256Before, /^[0-9a-f]{64}$/);
  assert.match(last.sha256After, /^[0-9a-f]{64}$/);
  assert.notEqual(last.sha256Before, last.sha256After);
  assert.equal(audit[0].event, 'startup-sync');
  const manifest = JSON.parse(await fs.readFile(path.join(src, '.redkern-splitter/manifest.json'), 'utf8'));
  assert.equal(manifest.stateSha256, last.sha256After);
  assert.equal(manifest.formatVersion, '1.0.0');
  assert.equal(manifest.host, 'pod-a');
});

test('FS-AUD-3 audit log rotates by size and keeps previous files', async () => {
  const dir = await tempProject();
  const fsx = new FsOps(path.join(dir, 'src'));
  const audit = new AuditLog(fsx, { maxBytes: 300, keep: 2 });
  for (let i = 0; i < 12; i += 1) await audit.append({ i, pad: 'x'.repeat(80) });
  const files = (await fs.readdir(path.join(dir, 'src/.redkern-splitter'))).sort();
  assert.deepEqual(files, ['audit.1.jsonl', 'audit.2.jsonl', 'audit.jsonl']);
  const current = await fs.readFile(path.join(dir, 'src/.redkern-splitter/audit.jsonl'), 'utf8');
  assert.ok(Buffer.byteLength(current) <= 300);
});

test('FS-AUD-2 write errors are recorded and the pass is retried', async () => {
  const { src, engine, flows } = await booted();
  const write = engine.fsx.writeAtomic.bind(engine.fsx);
  let failures = 1;
  engine.fsx.writeAtomic = async (rel, content) => {
    if (failures > 0 && !rel.startsWith('.redkern-splitter')) { failures -= 1; throw Object.assign(new Error('EIO simulated'), { code: 'EIO' }); }
    return write(rel, content);
  };
  engine.queue.retryDelay = 20;
  const next = clone(flows);
  next.find((n) => n.type === 'function').func = 'return "retried";';
  await engine.enqueue({ flows: next, rev: 'r1', type: 'nodes', diffIds: [next.find((n) => n.type === 'function').id] });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await engine.waitIdle();
  assert.ok([...(await snapshot(src)).values()].includes('return "retried";'));
  assert.ok((await readAudit(src)).some((r) => r.event === 'write-error' && r.error.code === 'EIO'));
});

test('FS-PERF-1 FS-PERF-3 deploy passes do not read src files back and create folders once', async () => {
  const { engine, flows } = await booted(makeFlows({ tabs: 20, nodesPerTab: 10, functionsPerTab: 3, configs: 2 }));
  const next = clone(flows);
  for (const fn of next.filter((n) => n.type === 'function').slice(0, 10)) fn.func += '//x';
  const ids = next.filter((n) => n.type === 'function').slice(0, 10).map((n) => n.id);
  const status = await engine.enqueue({ flows: next, rev: 'r1', type: 'nodes', diffIds: ids });
  // Only lock/manifest bookkeeping reads, never the content files.
  assert.ok(status.lastPass.ops.src.read <= 6 + Math.ceil(10 / 8), JSON.stringify(status.lastPass.ops));
  assert.equal(status.lastPass.ops.src.mkdir, 0);
  // One stat: the audit log size, re-read under the lock because other pods append too.
  assert.ok(status.lastPass.ops.src.stat <= 1);
});

test('FS-SEC-3 errors leave the plugin without stack traces or absolute paths', () => {
  const { safeError } = require('../../lib/engine.js');
  const error = Object.assign(new Error("EACCES: permission denied, open '/data/projects/demo/src/tabs/a.json'"), { code: 'EACCES' });
  const safe = safeError(error);
  assert.deepEqual(Object.keys(safe).sort(), ['code', 'message']);
  assert.equal(safe.code, 'EACCES');
  assert.ok(!safe.message.includes('/data/projects'));
});

test('FS-SPL-4 a deploy queued behind an audit-only job is not lost', async () => {
  const { src, engine, flows } = await booted();
  const holder = new SplitLock(new FsOps(src), { host: 'other', staleMs: 60_000, refreshMs: 10_000 });
  await holder.acquire();
  engine.queue.retryDelay = 20;
  const auditDone = engine.enqueueAudit({ event: 'reload', flowsRev: 'r0', nodes: 0 });
  const next = clone(flows);
  next.find((n) => n.type === 'function').func = 'return "behind audit";';
  const deployDone = engine.enqueue({ flows: next, rev: 'r1', type: 'nodes', diffIds: [next.find((n) => n.type === 'function').id] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await holder.release();
  await Promise.all([auditDone, deployDone]);
  assert.ok([...(await snapshot(src)).values()].includes('return "behind audit";'));
  assert.ok((await readAudit(src)).some((r) => r.event === 'reload'));
});
