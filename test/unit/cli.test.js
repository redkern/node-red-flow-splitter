'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { makeFlows, tempProject, makeEngine, listFiles } = require('../helpers/fixture.js');
const { main } = require('../../bin/redkern-flow-splitter.js');
const { compareFlows } = require('../../lib/verify.js');

async function quiet(fn) {
  const out = [];
  const log = console.log;
  const err = console.error;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => out.push(a.join(' '));
  try {
    return { code: await fn(), out: out.join('\n') };
  } finally {
    console.log = log;
    console.error = err;
  }
}

async function project() {
  const dir = await tempProject();
  const flows = makeFlows({ tabs: 5, nodesPerTab: 8, functionsPerTab: 2, configs: 2, subflows: 1 });
  await fs.writeFile(path.join(dir, 'flows.json'), JSON.stringify(flows, null, 4));
  const { engine } = makeEngine(dir);
  await engine.enqueue({ flows, rev: 'r', boot: true });
  await engine.close();
  return { dir, flows };
}

test('FS-CLI-1 build reproduces flows.json from src/', async () => {
  const { dir, flows } = await project();
  const out = path.join(dir, 'built.json');
  const { code } = await quiet(() => main(['build', '--project', dir, '--out', out]));
  assert.equal(code, 0);
  assert.equal(compareFlows(JSON.parse(await fs.readFile(out, 'utf8')), flows).equal, true);
});

test('FS-CLI-2 verify passes on a clean tree and fails (exit 1) on any manual change in src/', async () => {
  const { dir } = await project();
  assert.equal((await quiet(() => main(['verify', '--project', dir]))).code, 0);
  const src = path.join(dir, 'src');
  for (const rel of (await listFiles(src)).filter((r) => !r.startsWith('.redkern-splitter/')).slice(0, 6)) {
    const file = path.join(src, rel);
    const original = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, `${original} `);
    const result = await quiet(() => main(['verify', '--project', dir, '--json']));
    assert.equal(result.code, 1, rel);
    assert.ok(JSON.parse(result.out).drift.some((d) => d.path === rel));
    await fs.writeFile(file, original);
  }
  // Semantic difference in flows.json alone also fails.
  const flows = JSON.parse(await fs.readFile(path.join(dir, 'flows.json'), 'utf8'));
  flows[flows.length - 1].name = 'changed after split';
  await fs.writeFile(path.join(dir, 'flows.json'), JSON.stringify(flows));
  const changed = await quiet(() => main(['verify', '--project', dir]));
  assert.equal(changed.code, 1);
  assert.match(changed.out, /changed node/);
});

test('FS-CLI-4 position suppression verify reports ignored positions and build warns about stale layout', async () => {
  const { dir, flows } = await project();
  await fs.writeFile(path.join(dir, '.config.redkern-splitter.json'), JSON.stringify({ ignorePositionChanges: true }));
  flows.find((node) => node.type === 'change').x += 40;
  await fs.writeFile(path.join(dir, 'flows.json'), JSON.stringify(flows));
  const verified = await quiet(() => main(['verify', '--project', dir, '--json']));
  assert.equal(verified.code, 0);
  assert.equal(JSON.parse(verified.out).comparison.ignoredPositions.length, 1);
  const built = await quiet(() => main(['build', '--project', dir, '--out', path.join(dir, 'built.json')]));
  assert.equal(built.code, 0);
  assert.match(built.out, /outdated node positions/);
  flows.find((node) => node.type === 'change').name = 'changed';
  await fs.writeFile(path.join(dir, 'flows.json'), JSON.stringify(flows));
  assert.equal((await quiet(() => main(['verify', '--project', dir]))).code, 1);
});

test('FS-CLI-2 hash prints the manifest state hash; usage errors exit 2', async () => {
  const { dir } = await project();
  const manifest = JSON.parse(await fs.readFile(path.join(dir, 'src/.redkern-splitter/manifest.json'), 'utf8'));
  const { out } = await quiet(() => main(['hash', '--project', dir]));
  assert.equal(out.trim(), manifest.stateSha256);
  assert.equal((await quiet(() => main(['nope']))).code, 2);
  assert.equal((await quiet(() => main(['build', '--bogus']))).code, 2);
  assert.equal((await quiet(() => main(['verify', '--project', path.join(dir, 'missing')]))).code, 2);
});
