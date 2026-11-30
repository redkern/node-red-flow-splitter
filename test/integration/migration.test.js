'use strict';

// Section 8 / FS-CLI-3: migrate a project written by the real
// @yroshcha/node-red-contrib-flow-splitter-extended@1.3.2.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeUserDir, startNodeRed } = require('../helpers/nr.js');
const { listFiles } = require('../helpers/fixture.js');

const CACHE = path.join(__dirname, '..', '.cache', 'legacy');
const LEGACY = '@yroshcha/node-red-contrib-flow-splitter-extended';
const CLI = path.join(__dirname, '..', '..', 'bin', 'redkern-flow-splitter.js');

// The 1.3.2 fixture itself requires Node-RED >= 4.1.10.
function nodeRedSupportsLegacy() {
  const [major, minor, patch] = require('node-red/package.json').version.split('.').map(Number);
  return major > 4 || (major === 4 && (minor > 1 || (minor === 1 && patch >= 10)));
}

async function legacyInstalled() {
  if (!nodeRedSupportsLegacy()) {
    if (process.env.FS_REQUIRE_LEGACY_TESTS === '1') {
      throw new Error('Legacy migration tests require Node-RED 4.1.10 or later');
    }
    return false;
  }
  try {
    await fs.access(path.join(CACHE, 'node_modules', LEGACY, 'package.json'));
    return true;
  } catch {
    await fs.mkdir(CACHE, { recursive: true });
    try {
      execFileSync('npm', ['install', '--prefix', CACHE, `${LEGACY}@1.3.2`, '--omit=peer', '--no-audit', '--no-fund', '--no-package-lock'], { stdio: 'ignore', timeout: 120_000 });
      return true;
    } catch (error) {
      if (process.env.FS_REQUIRE_LEGACY_TESTS === '1') {
        throw new Error('Legacy migration fixture is required', { cause: error });
      }
      return false;
    }
  }
}

const flows = () => [
  { id: 'aa11111111111111', type: 'tab', label: 'Лояльність', disabled: false, info: '' },
  { id: 'bb22222222222222', type: 'tab', label: 'Notifications', disabled: false, info: 'Tab docs' },
  { id: 'cc33333333333333', type: 'subflow', name: 'Retry wrapper', info: '', in: [{ x: 40, y: 40, wires: [{ id: 'cd33333333333333' }] }], out: [{ x: 300, y: 40, wires: [{ id: 'cd33333333333333', port: 0 }] }] },
  { id: 'cd33333333333333', type: 'function', z: 'cc33333333333333', name: 'retry', func: 'return msg;', outputs: 1, x: 150, y: 40, wires: [[]] },
  { id: 'dd44444444444444', type: 'function', z: 'aa11111111111111', name: 'Нарахувати бонус', func: 'msg.payload = 1;\nreturn msg;', outputs: 1, initialize: '// init', finalize: '', info: 'Calculates the bonus', x: 100, y: 80, wires: [['ee55555555555555']] },
  { id: 'ee55555555555555', type: 'template', z: 'aa11111111111111', name: 'mail', field: 'payload', format: 'handlebars', syntax: 'mustache', template: 'Hello {{payload}}', output: 'str', x: 300, y: 80, wires: [[]] },
  { id: 'ff66666666666666', type: 'function', z: 'bb22222222222222', name: 'push', func: 'return [msg, null];', outputs: 2, x: 100, y: 80, wires: [[], []] },
  { id: '0077777777777777', type: 'subflow:cc33333333333333', z: 'bb22222222222222', name: '', x: 300, y: 80, wires: [[]] },
  { id: '1188888888888888', type: 'global-config', env: [], modules: {} }
];

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
}

async function legacyProject(fileFormat) {
  const userDir = await makeUserDir({ flows: flows() });
  // Run the old plugin only.
  await fs.rm(path.join(userDir, 'node_modules', '@redkern'), { recursive: true });
  await fs.mkdir(path.join(userDir, 'node_modules', '@yroshcha'), { recursive: true });
  await fs.symlink(path.join(CACHE, 'node_modules', LEGACY), path.join(userDir, 'node_modules', LEGACY), 'dir');
  if (fileFormat) {
    await fs.writeFile(path.join(userDir, '.config.flow-splitter.json'), JSON.stringify({ fileFormat, destinationFolder: 'src', tabsOrder: [], extractFunctionsTemplates: true, restoreFunctionsTemplates: false, enableArtifact: false, fastJsonSplit: true }));
  }
  await fs.writeFile(path.join(userDir, '.gitignore'), 'node_modules/\n.config.*.json\n!.config.flow-splitter.json\n!.config.redkern-splitter.json\n*.backup\n.flows*\n.sessions.json\nlib/\n');
  const nr = await startNodeRed({ userDir, adminAuth: false });
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const files = await listFiles(path.join(userDir, 'src'));
    if (files.some((f) => f.endsWith('.js')) && files.some((f) => f.startsWith('config-nodes/'))) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  await nr.stop();
  await fs.rm(path.join(userDir, 'node_modules', '@yroshcha'), { recursive: true });
  git(userDir, 'init', '-q');
  git(userDir, 'add', '-A');
  git(userDir, 'commit', '-qm', 'legacy 1.3.2 layout');
  return userDir;
}

function porcelain(userDir) {
  git(userDir, 'add', '-A');
  return git(userDir, 'status', '--porcelain=v1', '-M').split('\n').filter(Boolean);
}

for (const format of ['json', 'yaml']) {
  test(`FS-CLI-3 Section 8 CLI migrate of a 1.3.2 ${format} project: code files are git renames; verify passes`, async (t) => {
    if (!(await legacyInstalled())) return t.skip('legacy 1.3.2 package not available (offline or Node-RED < 4.1.10)');
    const userDir = await legacyProject(format);
    const before = await listFiles(path.join(userDir, 'src'));
    assert.ok(before.some((f) => f.endsWith('.manifest.json')), before.join());
    execFileSync(process.execPath, [CLI, 'migrate', '--project', userDir], { encoding: 'utf8' });
    const lines = porcelain(userDir);
    const renamed = lines.filter((l) => l.startsWith('R'));
    const deleted = lines.filter((l) => l.startsWith('D ')).map((l) => l.slice(3));
    const added = lines.filter((l) => l.startsWith('A ')).map((l) => l.slice(3));
    // Every extracted code/doc file moves as a rename.
    for (const old of before.filter((f) => /\.(js|md|hbs|vue|html)$/.test(f))) {
      assert.ok(renamed.some((l) => l.includes(`src/${old} ->`)), `${old} not renamed:\n${lines.join('\n')}`);
    }
    if (format === 'json') {
      const pairs = deleted.filter((d) => d.endsWith('.json') && !d.endsWith('.manifest.json'));
      assert.deepEqual(pairs, [], `delete+add pairs:\n${lines.join('\n')}`);
    }
    t.diagnostic(`git status after migration (${format}):\n${lines.join('\n')}`);
    void added;
    const cfg = JSON.parse(await fs.readFile(path.join(userDir, '.config.redkern-splitter.json'), 'utf8'));
    assert.equal(cfg.fileFormat, 'json');
    assert.equal(cfg.extractCode, true);
    const audit = (await fs.readFile(path.join(userDir, 'src/.redkern-splitter/audit.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(audit.some((r) => r.event === 'migration'));
    const verify = execFileSync(process.execPath, [CLI, 'verify', '--project', userDir], { encoding: 'utf8' });
    assert.match(verify, /^OK/);
  });
}

test('Section 8 the plugin migrates a 1.3.2 project on its first start and stays idle afterwards', async (t) => {
  if (!(await legacyInstalled())) return t.skip('legacy 1.3.2 package not available (offline or Node-RED < 4.1.10)');
  const userDir = await legacyProject('json');
  await fs.mkdir(path.join(userDir, 'node_modules', '@redkern'), { recursive: true });
  await fs.symlink(path.resolve(__dirname, '..', '..'), path.join(userDir, 'node_modules', '@redkern', 'node-red-flow-splitter'), 'dir');
  let nr = await startNodeRed({ userDir });
  try {
    const status = await nr.waitStatus((s) => s.state === 'complete');
    assert.equal(status.lastPass.type, 'migration');
  } finally {
    await nr.stop();
  }
  const lines = porcelain(userDir);
  assert.ok(lines.some((l) => l.startsWith('R') && l.includes('.js')), lines.join('\n'));
  git(userDir, 'commit', '-qm', 'migration');
  nr = await startNodeRed({ userDir });
  try {
    const status = await nr.waitStatus((s) => s.state === 'complete');
    assert.equal(status.lastPass.written, 0);
  } finally {
    await nr.stop();
  }
  assert.deepEqual(porcelain(userDir), []);
});
