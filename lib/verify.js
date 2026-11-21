'use strict';

const { deepEqual, stripCredentials } = require('./canonical.js');

/**
 * FS-CLI-2: semantic comparison of two flow arrays: same node set, same node
 * content (key order ignored), same tab order. Credentials are ignored.
 */
function compareFlows(expected, actual) {
  let invalid = 0;
  const index = (flows) => {
    const map = new Map();
    const duplicates = [];
    for (const node of flows) {
      if (!node || typeof node !== 'object' || Array.isArray(node) || typeof node.id !== 'string' || node.id === '') {
        invalid += 1;
        continue;
      }
      if (map.has(node.id)) duplicates.push(node.id);
      map.set(node.id, stripCredentials(node));
    }
    return { map, duplicates };
  };
  const a = index(expected);
  const b = index(actual);
  const missing = [];
  const extra = [];
  const changed = [];
  for (const [id, node] of b.map) {
    if (!a.map.has(id)) missing.push(id);
    else if (!deepEqual(a.map.get(id), node)) changed.push(id);
  }
  for (const id of a.map.keys()) if (!b.map.has(id)) extra.push(id);
  const tabs = (flows) => flows.filter((node) => node && node.type === 'tab').map((node) => node.id);
  const tabOrderEqual = deepEqual(tabs(expected), tabs(actual));
  const duplicates = [...new Set([...a.duplicates, ...b.duplicates])];
  return {
    equal: !missing.length && !extra.length && !changed.length && tabOrderEqual && !duplicates.length && invalid === 0,
    invalid,
    missing: missing.sort(),
    extra: extra.sort(),
    changed: changed.sort(),
    tabOrderEqual,
    duplicates
  };
}

/** Files whose hash differs from the manifest, plus missing and unknown files. */
function compareWithManifest(files, manifestFiles) {
  const drift = [];
  for (const [rel, expectedSha] of Object.entries(manifestFiles || {})) {
    const entry = files.get(rel);
    if (!entry) drift.push({ path: rel, kind: 'missing' });
    else if (entry.sha !== expectedSha) drift.push({ path: rel, kind: 'modified' });
  }
  for (const rel of files.keys()) {
    if (!Object.hasOwn(manifestFiles || {}, rel)) drift.push({ path: rel, kind: 'unknown' });
  }
  return drift.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}

module.exports = { compareFlows, compareWithManifest };
