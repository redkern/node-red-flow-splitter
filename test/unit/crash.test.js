'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fork } = require('node:child_process');
const { makeFlows, tempProject, makeEngine, listFiles } = require('../helpers/fixture.js');
const { main } = require('../../bin/redkern-flow-splitter.js');

test('FS-FMT-7 kill -9 in the middle of a pass leaves no broken file; the next pass completes src/', async () => {
  const dir = await tempProject();
  const child = fork(path.join(__dirname, '..', 'helpers', 'crash-child.js'), [dir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  await new Promise((resolve, reject) => {
    child.on('message', (msg) => { if (msg.writing) { child.kill('SIGKILL'); resolve(); } if (msg.done) reject(new Error('child finished before kill')); });
    child.on('error', reject);
  });
  await new Promise((resolve) => child.on('exit', resolve));
  const src = path.join(dir, 'src');
  const files = (await listFiles(src)).filter((rel) => rel.endsWith('.json') && !rel.includes('.rks-tmp-'));
  assert.ok(files.length > 10);
  for (const rel of files) JSON.parse(await fs.readFile(path.join(src, rel), 'utf8'));

  // Fail closed on the stale lock; simulate operator cleanup after confirming
  // the killed process has exited.
  const flows = makeFlows({ tabs: 120, nodesPerTab: 40, functionsPerTab: 8, configs: 10 });
  const { engine } = makeEngine(dir, { host: 'pod-next', settings: { lockStaleMs: 200, lockRefreshMs: 50 } });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await fs.unlink(path.join(src, '.redkern-splitter/lock'));
  const status = await engine.enqueue({ flows, rev: 'crash', boot: true });
  assert.equal(status.state, 'complete', JSON.stringify(status.lastError));
  assert.ok(!(await listFiles(src)).some((rel) => rel.includes('.rks-tmp-')));
  await fs.writeFile(path.join(dir, 'flows.json'), JSON.stringify(flows));
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(await main(['verify', '--project', dir]), 0);
  } finally {
    console.log = log;
  }
  await engine.close();
});
