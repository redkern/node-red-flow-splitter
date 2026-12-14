'use strict';

const { UNIT_DIRS, TABS_ORDER_FILE } = require('./constants.js');
const { assignBases } = require('./naming.js');
const { put, orderNode, compareIds, toJson } = require('./canonical.js');
const { extractionsFor, needsEscape, FILE_REF, RAW_REF } = require('./extract.js');

/**
 * FS-PERF-4: groups every node into its unit (tab, subflow or standalone
 * config node) in two linear passes. Unit keys are the head node IDs (node
 * IDs are unique across a flow configuration).
 * @param {Array<Record<string, any>>} flows
 * @param {() => Promise<void> | void} [maybeYield] called every 1024 nodes
 */
// Layout fingerprint: Node-RED's deploy diff (diffNodes) ignores x, y and
// wires, and for groups also nodes, style, w and h. Rewiring is reported in
// diff.rewired, so the fingerprint covers positions and group geometry only.
// Two independent 32-bit hashes, no string allocation per node.
const F64 = new Float64Array(1);
const U32 = new Uint32Array(F64.buffer);
const SEED_A = 16777619;
const SEED_B = 0x5bd1e995;
function mixNumber(unit, value) {
  if (typeof value === 'number') {
    F64[0] = value;
    unit.fa = Math.imul(Math.imul(unit.fa ^ U32[0], SEED_A) ^ U32[1], SEED_A);
    unit.fb = Math.imul(Math.imul(unit.fb ^ U32[0], SEED_B) ^ U32[1], SEED_B);
  } else {
    mixString(unit, value === undefined ? '\u0000u' : JSON.stringify(value) ?? '\u0000');
  }
}
function mixString(unit, str) {
  let a = unit.fa;
  let b = unit.fb;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    a = Math.imul(a ^ c, SEED_A);
    b = Math.imul(b ^ c, SEED_B);
  }
  unit.fa = a;
  unit.fb = b;
}
function mixNode(unit, node) {
  mixNumber(unit, node.x);
  mixNumber(unit, node.y);
  if (node.type === 'group') {
    mixNumber(unit, node.w);
    mixNumber(unit, node.h);
    mixString(unit, JSON.stringify([node.id, node.nodes, node.style]) ?? '');
  }
}

function newUnit(kind, node) {
  const unit = { key: node.id, kind, id: node.id, head: node, members: [], fa: 0x811c9dc5, fb: 0x12345678 };
  // Node-RED's diff reports only env/disabled of a tab: fingerprint the whole
  // head node (tab, subflow or config node) so info, locked, label case etc.
  // are never missed.
  mixString(unit, JSON.stringify(node) ?? '');
  mixNode(unit, node);
  return unit;
}

function indexGen(flows) {
  const units = new Map();
  const nodeUnit = new Map();
  const tabOrder = [];
  const invalid = [];
  return {
    units,
    nodeUnit,
    tabOrder,
    invalid,
    first(node) {
      if (node === null || typeof node !== 'object' || Array.isArray(node) || typeof node.id !== 'string' || node.id === '') {
        invalid.push(node === null || typeof node !== 'object' ? { value: node } : { id: node.id, type: node.type });
        return;
      }
      const type = node.type;
      if (type === 'tab') {
        units.set(node.id, newUnit('tab', node));
        tabOrder.push(node.id);
      } else if (type === 'subflow') {
        units.set(node.id, newUnit('subflow', node));
      }
    },
    second(node) {
      if (node === null || typeof node !== 'object' || Array.isArray(node) || typeof node.id !== 'string' || node.id === '') return;
      if (nodeUnit.has(node.id)) {
        invalid.push({ id: node.id, type: node.type, duplicate: true });
        return;
      }
      const type = node.type;
      let key = node.id;
      if (type !== 'tab' && type !== 'subflow') {
        const parent = node.z ? units.get(node.z) : undefined;
        if (parent !== undefined && parent.kind !== 'config') {
          parent.members.push(node);
          mixNode(parent, node);
          key = parent.key;
        } else {
          // Global config nodes and anything whose parent is missing keep a file of their own.
          units.set(key, newUnit('config', node));
        }
      }
      nodeUnit.set(node.id, key);
    }
  };
}

function indexFlows(flows) {
  const gen = indexGen(flows);
  for (const node of flows) gen.first(node);
  for (const node of flows) gen.second(node);
  return { units: gen.units, nodeUnit: gen.nodeUnit, tabOrder: gen.tabOrder, invalid: gen.invalid };
}

async function indexFlowsAsync(flows, maybeYield) {
  const gen = indexGen(flows);
  const n = flows.length;
  for (let i = 0; i < n; i += 1) {
    gen.first(flows[i]);
    if ((i & 1023) === 1023) await maybeYield();
  }
  for (let i = 0; i < n; i += 1) {
    gen.second(flows[i]);
    if ((i & 1023) === 1023) await maybeYield();
  }
  return { units: gen.units, nodeUnit: gen.nodeUnit, tabOrder: gen.tabOrder, invalid: gen.invalid };
}

/** Base names for every unit, per unit directory. */
function unitBases(units) {
  const byKind = { tab: [], subflow: [], config: [] };
  for (const unit of units.values()) {
    byKind[unit.kind].push({
      id: unit.id,
      label: unit.kind === 'tab' ? unit.head.label : unit.head.name,
      fallback: unit.kind === 'config' ? unit.head.type : unit.kind
    });
  }
  const bases = new Map();
  for (const kind of Object.keys(byKind)) {
    for (const [id, base] of assignBases(byKind[kind])) bases.set(id, base);
  }
  return bases;
}

function unitPaths(unit, base) {
  const dir = UNIT_DIRS[unit.kind];
  return { json: `${dir}/${base}.json`, dir: `${dir}/${base}` };
}

/** Fingerprint of everything the deploy diff does not report (see mixNode). */
function layoutFingerprint(unit) {
  return `${unit.fa >>> 0}.${unit.fb >>> 0}.${unit.members.length}`;
}

/**
 * FS-FMT-*: renders one unit into its files. Pure and synchronous.
 * @returns {Map<string, string>} relative path -> content
 */
function renderUnit(unit, base, { extractCode = true, refs, positions } = {}) {
  const files = new Map();
  const paths = unitPaths(unit, base);
  const nodes = [unit.head, ...unit.members.slice().sort(compareIds)];
  const extracted = new Map();
  if (extractCode) {
    const items = [];
    for (const node of nodes) {
      const ex = extractionsFor(node);
      if (ex.length) {
        extracted.set(node.id, ex);
        items.push({ id: node.id, label: node.type === 'tab' ? node.label : node.name, fallback: node.type });
      }
    }
    if (items.length) {
      const nodeBases = assignBases(items);
      for (const node of nodes) {
        const ex = extracted.get(node.id);
        if (!ex) continue;
        const nodeBase = nodeBases.get(String(node.id));
        for (const item of ex) {
          item.name = `${nodeBase}${item.suffix}`;
          files.set(`${paths.dir}/${item.name}`, node[item.key]);
          if (refs) refs.push({ nodeId: node.id, key: item.key, rel: `${paths.dir}/${item.name}` });
        }
      }
    }
  }
  const out = nodes.map((node) => {
    const ex = extracted.get(node.id);
    let copy = node;
    let cloned = false;
    const set = (key, value) => {
      if (!cloned) { copy = { ...node }; cloned = true; }
      put(copy, key, value);
    };
    for (const key of Object.keys(node)) {
      if (needsEscape(node[key])) set(key, { [RAW_REF]: node[key] });
    }
    const position = positions?.get(node.id);
    if (position && position.type === node.type) {
      set('x', position.x);
      set('y', position.y);
    }
    if (ex) for (const item of ex) set(item.key, { [FILE_REF]: item.name });
    return orderNode(copy);
  });
  files.set(paths.json, toJson(out));
  return files;
}

function renderTabsOrder(tabOrder) {
  return toJson(tabOrder);
}

module.exports = { indexFlows, indexFlowsAsync, unitBases, unitPaths, renderUnit, renderTabsOrder, layoutFingerprint, TABS_ORDER_FILE };
