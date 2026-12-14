'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { readSettings, settingsDisabled } = require('../../lib/settings.js');
const { loadProjectConfig, gitattributesUpdate, metadataAttributesUpdate, resolveProject } = require('../../lib/project.js');
const { tempProject } = require('../helpers/fixture.js');

function withEnv(env, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('FS-PERF-2 FS-REL-1 settings: env, then settings.js redkern.splitter, then defaults', () => {
  const RED = { settings: { redkern: { splitter: { concurrency: 4, onDrift: 'overwrite' } } } };
  withEnv({ REDKERN_SPLITTER_ROLE: undefined, REDKERN_SPLITTER_CONCURRENCY: undefined, REDKERN_SPLITTER_RELOAD_ENABLED: undefined }, () => {
    const r = readSettings(RED);
    assert.equal(r.value.role, 'worker');
    assert.equal(r.value.concurrency, 4);
    assert.equal(r.value.reloadEnabled, false);
    assert.equal(r.value.onDrift, 'overwrite');
  });
  withEnv({ REDKERN_SPLITTER_ROLE: 'master', REDKERN_SPLITTER_CONCURRENCY: '16', REDKERN_SPLITTER_RELOAD_ENABLED: 'true' }, () => {
    const r = readSettings(RED);
    assert.equal(r.value.role, 'master');
    assert.equal(r.value.concurrency, 16);
    assert.equal(r.value.reloadEnabled, true);
  });
  withEnv({ REDKERN_SPLITTER_ROLE: 'primary' }, () => assert.equal(readSettings({ settings: {} }).ok, false));
  withEnv({ REDKERN_SPLITTER_CONCURRENCY: '0' }, () => assert.equal(readSettings({ settings: {} }).ok, false));
  assert.equal(readSettings({ settings: {} }).value.concurrency, 8);
  assert.equal(settingsDisabled({ settings: { redkern: { splitter: { enabled: false } } } }), true);
});

test('FS-FMT-0 FS-FMT-6 fileFormat is always json; yaml, empty or unknown values warn', async () => {
  for (const value of ['yaml', '', 'xml']) {
    const dir = await tempProject();
    await fs.writeFile(path.join(dir, '.config.redkern-splitter.json'), JSON.stringify({ fileFormat: value }));
    const loaded = await loadProjectConfig(dir);
    assert.equal(loaded.config.fileFormat, 'json');
    assert.equal(loaded.warnings.length, 1);
  }
  const dir = await tempProject();
  const loaded = await loadProjectConfig(dir);
  assert.deepEqual(loaded.config, { destinationFolder: 'src', fileFormat: 'json', extractCode: true, ignorePositionChanges: false, collapseMetadataDiff: false });
  assert.equal(loaded.warnings.length, 0);
});

test('FS-FMT-0 Section 8 legacy .config.flow-splitter.json is translated (yaml becomes json)', async () => {
  const dir = await tempProject();
  await fs.writeFile(path.join(dir, '.config.flow-splitter.json'), JSON.stringify({ fileFormat: 'yaml', destinationFolder: 'flows-src', extractFunctionsTemplates: false, enableArtifact: true, tabsOrder: ['a'] }));
  const loaded = await loadProjectConfig(dir);
  assert.deepEqual(loaded.config, { destinationFolder: 'flows-src', fileFormat: 'json', extractCode: false, ignorePositionChanges: false, collapseMetadataDiff: false });
  assert.ok(loaded.legacy);
  const written = JSON.parse(loaded.toWrite);
  assert.equal(written.fileFormat, 'json');
  assert.deepEqual(written.droppedOptions.sort(), ['enableArtifact', 'fileFormat', 'tabsOrder']);
});

test('FS-PRJ-5 FS-PRJ-6 project diff options warn about stale layouts and GitLab metadata attributes are reversible', async () => {
  const dir = await tempProject();
  await fs.writeFile(path.join(dir, '.config.redkern-splitter.json'), JSON.stringify({ ignorePositionChanges: true, collapseMetadataDiff: true }));
  const loaded = await loadProjectConfig(dir);
  assert.equal(loaded.config.ignorePositionChanges, true);
  assert.equal(loaded.config.collapseMetadataDiff, true);
  assert.match(loaded.warnings.join(' '), /outdated layout/);
  const original = '*.png binary\n';
  const updated = metadataAttributesUpdate(original, 'flow src', true);
  assert.match(updated, /"\/flow src\/\.redkern-splitter\/manifest\.json" gitlab-generated/);
  execFileSync('git', ['init', '-q', dir]);
  await fs.writeFile(path.join(dir, '.gitattributes'), updated);
  const attr = execFileSync('git', ['-C', dir, 'check-attr', 'gitlab-generated', '--', 'flow src/.redkern-splitter/manifest.json'], { encoding: 'utf8' });
  assert.match(attr, /gitlab-generated: set/);
  assert.equal(metadataAttributesUpdate(updated, 'flow src', true), null);
  assert.equal(metadataAttributesUpdate(updated, 'flow src', false), original);
  assert.throws(() => metadataAttributesUpdate('# BEGIN redkern-splitter metadata diff\n', 'src', false), /Invalid/);
});

test('FS-SEC-2 destinationFolder cannot leave the project', async () => {
  const dir = await tempProject();
  await fs.writeFile(path.join(dir, '.config.redkern-splitter.json'), JSON.stringify({ destinationFolder: '../outside' }));
  assert.equal((await loadProjectConfig(dir)).config.destinationFolder, 'src');
});

test('FS-PRJ-4 FS-PRJ-1 gitattributes line and project resolution', async () => {
  assert.equal(gitattributesUpdate(null, 'flows.json'), 'flows.json -diff linguist-generated=true\n');
  assert.equal(gitattributesUpdate('*.png binary', 'flows.json'), '*.png binary\nflows.json -diff linguist-generated=true\n');
  assert.equal(gitattributesUpdate('flows.json -diff linguist-generated=true\n', 'flows.json'), null);
  const userDir = await tempProject();
  const plain = await resolveProject({ settings: { userDir, flowFile: 'flows.json' } });
  assert.deepEqual(plain, { dir: userDir, flowFile: 'flows.json', project: null });
  await fs.mkdir(path.join(userDir, 'projects', 'demo'), { recursive: true });
  await fs.writeFile(path.join(userDir, 'projects', 'demo', 'package.json'), JSON.stringify({ 'node-red': { settings: { flowFile: 'app.json' } } }));
  const withProject = await resolveProject({ settings: { userDir, editorTheme: { projects: { enabled: true } }, get: (k) => (k === 'projects' ? { activeProject: 'demo' } : undefined) } });
  assert.deepEqual(withProject, { dir: path.join(userDir, 'projects', 'demo'), flowFile: 'app.json', project: 'demo' });
});
