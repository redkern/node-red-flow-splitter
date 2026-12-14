'use strict';

// FS-FMT-4 / FS-FMT-5: stable key order and byte-stable JSON.
// Top-level node keys: Node-RED's common leading keys, then the remaining keys
// in alphabetical order, then Node-RED's trailing layout keys. Nested values
// keep the order they have in the flow (it is part of the node's own data).

const HEAD = ['id', 'type', 'z', 'g', 'name', 'label'];
const TAIL = ['x', 'y', 'w', 'h', 'wires'];
const HEAD_SET = new Set(HEAD);
const TAIL_SET = new Set(TAIL);
// FS-FMT-9: credentials never reach src/.
const DROP = new Set(['credentials']);

/** Sets an own property, also for keys like "__proto__". */
function put(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function orderNode(node) {
  const out = {};
  for (const key of HEAD) if (Object.hasOwn(node, key) && !DROP.has(key)) put(out, key, node[key]);
  const middle = Object.keys(node).filter((key) => !HEAD_SET.has(key) && !TAIL_SET.has(key) && !DROP.has(key)).sort();
  for (const key of middle) put(out, key, node[key]);
  for (const key of TAIL) if (Object.hasOwn(node, key)) put(out, key, node[key]);
  return out;
}

function compareIds(a, b) {
  const x = String(a.id);
  const y = String(b.id);
  return x < y ? -1 : x > y ? 1 : 0;
}

function toJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Deep equality that ignores object key order (arrays stay ordered). */
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const key of ka) if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) return false;
  return true;
}

function stripCredentials(node) {
  if (!Object.hasOwn(node, 'credentials')) return node;
  const copy = { ...node };
  delete copy.credentials;
  return copy;
}

function hasCanvasPosition(node) {
  return typeof node.z === 'string' && node.z !== '' && typeof node.x === 'number' && typeof node.y === 'number';
}

module.exports = { put, orderNode, compareIds, toJson, deepEqual, stripCredentials, hasCanvasPosition };
