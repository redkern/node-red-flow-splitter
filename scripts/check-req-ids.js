'use strict';

// Every requirement ID of docs/requirements.md is referenced by at least one
// test, the benchmark or a check script; no test references an unknown ID.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const spec = fs.readFileSync(path.join(root, 'docs', 'requirements.md'), 'utf8');
const ids = new Set(spec.match(/\bFS-[A-Z]+-\d+\b/g));

const sources = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) { if (entry.name !== '.cache') walk(rel); } else if (rel.endsWith('.js')) sources.push(rel);
  }
};
walk('test');
walk('bench');
walk('scripts');
const referenced = new Map();
for (const rel of sources) {
  for (const id of fs.readFileSync(path.join(root, rel), 'utf8').match(/\bFS-[A-Z]+-\d+\b/g) || []) {
    if (!referenced.has(id)) referenced.set(id, new Set());
    referenced.get(id).add(rel);
  }
}
const missing = [...ids].filter((id) => !referenced.has(id));
const unknown = [...referenced.keys()].filter((id) => !ids.has(id));
if (missing.length || unknown.length) {
  if (missing.length) console.error(`requirements without a test: ${missing.join(', ')}`);
  if (unknown.length) console.error(`unknown requirement IDs in tests: ${unknown.join(', ')}`);
  process.exit(1);
}
console.log(`requirements check: ${ids.size} IDs, all covered`);
