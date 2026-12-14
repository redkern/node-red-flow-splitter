'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { indexFlows, unitBases, renderUnit } = require('../../lib/split.js');
const { assemble } = require('../../lib/build.js');
const { compareFlows } = require('../../lib/verify.js');
const { sha256 } = require('../../lib/naming.js');
const { makeFlows, clone } = require('../helpers/fixture.js');

function renderAll(flows, options) {
  const index = indexFlows(flows);
  const bases = unitBases(index.units);
  const files = new Map();
  for (const [key, unit] of index.units) for (const [rel, content] of renderUnit(unit, bases.get(key), options)) files.set(rel, content);
  files.set('tabs-order.json', `${JSON.stringify(index.tabOrder, null, 2)}\n`);
  return files;
}

function asScan(files) {
  return new Map([...files].map(([rel, content]) => [rel, { content, sha: sha256(content) }]));
}

const special = () => [
  { id: 't1', type: 'tab', label: 'Main', info: '# Tab doc\n' },
  { id: 'f1', type: 'function', z: 't1', name: 'calc', func: 'return msg;\r\n', initialize: 'x', finalize: 'y', info: 'docs', x: 1, y: 2, wires: [[]] },
  { id: 'tp1', type: 'template', z: 't1', name: 'mail', format: 'handlebars', syntax: 'mustache', template: 'Hi {{name}}', x: 1, y: 2, wires: [[]] },
  { id: 'tp2', type: 'template', z: 't1', name: 'page', format: 'html', template: '<b/>', x: 1, y: 2, wires: [[]] },
  { id: 'u2', type: 'ui-template', z: 't1', name: 'card', format: '<template><div/></template>', x: 1, y: 2, wires: [] },
  { id: 'u1', type: 'ui_template', z: 't1', name: 'old card', format: '<div/>', x: 1, y: 2, wires: [] },
  { id: 'lit', type: 'change', z: 't1', name: '', data: { $file: 'evil.js' }, other: { $raw: 1 }, x: 1, y: 2, wires: [] },
  { id: 'cred', type: 'mqtt-broker', name: 'b', credentials: { user: 'u', password: 'secret' } },
  { id: 'scoped', type: 'mqtt-broker', z: 't1', name: 'scoped' },
  { id: 'g1', type: 'group', z: 't1', nodes: ['f1'], style: { label: true }, w: 100, h: 50, x: 0, y: 0 },
  { id: 'orphan', type: 'debug', z: 'missing-tab', x: 1, y: 1, wires: [] }
];

test('FS-CLI-4 position comparison ignores only canvas coordinates, not other layout or orphan data', () => {
  const before = special();
  const moved = clone(before);
  moved.find((node) => node.id === 'f1').x += 10;
  let result = compareFlows(before, moved, { ignorePositionChanges: true });
  assert.equal(result.equal, true);
  assert.deepEqual(result.ignoredPositions, ['f1']);
  moved.find((node) => node.id === 'g1').w += 10;
  moved.find((node) => node.id === 'orphan').x += 10;
  result = compareFlows(before, moved, { ignorePositionChanges: true });
  assert.deepEqual(result.changed, ['g1', 'orphan']);
  assert.deepEqual(result.ignoredPositions, ['f1']);
});

test('FS-FMT-8 code extraction into .js/.initialize.js/.finalize.js/.md/.mustache/.html/.vue', () => {
  const files = renderAll(special());
  const names = [...files.keys()].sort();
  const has = (id, suffix) => names.some((name) => new RegExp(`--${id}[0-9a-f]*${suffix.replace('.', '\\.')}$`).test(name));
  for (const [id, suffix] of [['f1', '.js'], ['f1', '.initialize.js'], ['f1', '.finalize.js'], ['f1', '.md'], ['tp1', '.mustache'], ['tp2', '.html'], ['u2', '.vue'], ['u1', '.html'], ['t1', '.md']]) {
    assert.ok(has(id, suffix), `missing ${id}${suffix} in ${names.join(', ')}`);
  }
  const tabFile = names.find((n) => /^tabs\/main--t1[0-9a-f]*\.json$/.test(n));
  const tab = JSON.parse(files.get(tabFile));
  const fn = tab.find((node) => node.id === 'f1');
  assert.match(fn.func.$file, /^calc--f1[0-9a-f]*\.js$/);
  assert.equal(files.get(`${tabFile.slice(0, -5)}/${fn.func.$file}`), 'return msg;\r\n', 'code is stored byte-exact');
});

test('FS-FMT-9 credentials never reach src/', () => {
  const files = renderAll(special());
  for (const content of files.values()) assert.ok(!content.includes('secret'));
});

test('FS-FMT-4 / FS-FMT-5 nodes sorted by ID, stable key order, 2-space JSON, LF, final newline, no BOM', () => {
  const flows = special();
  const shuffled = clone(flows).reverse().map((node) => Object.fromEntries(Object.entries(node).reverse()));
  const a = renderAll(flows);
  const b = renderAll(shuffled);
  assert.deepEqual([...a.entries()].sort(), [...b.entries()].sort());
  const tabFile = [...a.keys()].find((n) => n.startsWith('tabs/') && n.endsWith('.json'));
  const text = a.get(tabFile);
  assert.ok(text.endsWith(']\n'));
  assert.ok(!text.includes('\r'));
  assert.notEqual(text.charCodeAt(0), 0xfeff);
  assert.match(text, /^\[\n {2}\{\n {4}"id"/);
  const nodes = JSON.parse(text);
  const ids = nodes.slice(1).map((node) => node.id);
  assert.deepEqual(ids, ids.slice().sort());
  assert.deepEqual(Object.keys(nodes.find((n) => n.id === 'g1')), ['id', 'type', 'z', 'nodes', 'style', 'x', 'y', 'w', 'h']);
});

test('FS-CLI-1 build is the exact inverse of the split (lossless, incl. escapes and orphans)', () => {
  for (const flows of [special(), makeFlows({ tabs: 5, nodesPerTab: 20, functionsPerTab: 4, configs: 3, subflows: 2 })]) {
    const { flows: rebuilt } = assemble(asScan(renderAll(flows)));
    const expected = flows.map((node) => { const copy = { ...node }; delete copy.credentials; return copy; });
    const result = compareFlows(rebuilt, expected);
    assert.equal(result.equal, true, JSON.stringify(result));
  }
});

test('FS-CLI-1 extraction can be switched off', () => {
  const files = renderAll(special(), { extractCode: false });
  assert.ok([...files.keys()].every((n) => n.endsWith('.json')));
  const { flows } = assemble(asScan(files));
  assert.equal(compareFlows(flows, special().map((n) => { const c = { ...n }; delete c.credentials; return c; })).equal, true);
});

test('FS-SEC-2 build rejects references that leave the unit directory', () => {
  const files = new Map([
    ['tabs/a--t1.json', JSON.stringify([{ id: 't1', type: 'tab' }, { id: 'n', type: 'function', z: 't1', func: { $file: '../../../etc/passwd' } }])]
  ]);
  assert.throws(() => assemble(asScan(files)), (error) => error.code === 'BUILD_FAILED' && /unsafe file reference/.test(error.message));
});

test('FS-FMT-3 tab order lives only in tabs-order.json', () => {
  const flows = makeFlows({ tabs: 4, nodesPerTab: 2, functionsPerTab: 1, configs: 0 });
  const a = renderAll(flows);
  const tabs = flows.filter((n) => n.type === 'tab');
  const reordered = [tabs[2], tabs[0], tabs[3], tabs[1], ...flows.filter((n) => n.type !== 'tab')];
  const b = renderAll(reordered);
  const changed = [...a.keys()].filter((k) => a.get(k) !== b.get(k));
  assert.deepEqual(changed, ['tabs-order.json']);
  const rebuilt = assemble(asScan(b)).flows.filter((n) => n.type === 'tab').map((n) => n.id);
  assert.deepEqual(rebuilt, [tabs[2], tabs[0], tabs[3], tabs[1]].map((n) => n.id));
});
