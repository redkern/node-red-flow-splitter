'use strict';

const { UNIT_DIRS, TABS_ORDER_FILE } = require('./constants.js');
const { isSafeFileName } = require('./naming.js');
const { isFileRef, isRaw, FILE_REF, RAW_REF } = require('./extract.js');
const { compareIds, put } = require('./canonical.js');

class BuildError extends Error {
  constructor(issues) {
    super(`Cannot build flows from src: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`);
    this.name = 'BuildError';
    this.code = 'BUILD_FAILED';
    this.issues = issues;
  }
}

/**
 * FS-CLI-1 / FS-REL-1: rebuilds the flows array from the files read by scanSrc
 * (with keepContent). Throws BuildError listing every problem.
 * @param {Map<string, { content: string }>} files
 * @returns {{ flows: Array<Record<string, any>>, referenced: Set<string> }}
 */
function assemble(files) {
  const issues = [];
  const referenced = new Set();
  const parsed = { tab: [], subflow: [], config: [] };
  for (const [kind, dir] of Object.entries(UNIT_DIRS)) {
    const prefix = `${dir}/`;
    const units = [...files.keys()].filter((rel) => rel.startsWith(prefix) && rel.endsWith('.json') && !rel.slice(prefix.length).includes('/')).sort();
    for (const rel of units) {
      referenced.add(rel);
      let nodes;
      try {
        nodes = JSON.parse(files.get(rel).content);
      } catch (error) {
        issues.push({ path: rel, message: `invalid JSON (${error.message})` });
        continue;
      }
      if (!Array.isArray(nodes) || nodes.length === 0 || nodes.some((node) => !node || typeof node !== 'object' || typeof node.id !== 'string')) {
        issues.push({ path: rel, message: 'expected a non-empty array of nodes' });
        continue;
      }
      if (kind !== 'config' && nodes[0].type !== kind) {
        issues.push({ path: rel, message: `first node must be of type ${kind}` });
        continue;
      }
      const unitDir = rel.slice(0, -'.json'.length);
      const resolved = nodes.map((node) => {
        const out = {};
        const set = (key, value) => put(out, key, value);
        for (const [key, value] of Object.entries(node)) {
          if (isFileRef(value)) {
            const name = value[FILE_REF];
            const target = `${unitDir}/${name}`;
            if (!isSafeFileName(name)) {
              issues.push({ path: rel, message: `unsafe file reference "${name}"` });
            } else if (!files.has(target)) {
              issues.push({ path: rel, message: `missing referenced file ${target}` });
            } else {
              referenced.add(target);
              set(key, files.get(target).content);
            }
          } else if (isRaw(value)) {
            set(key, value[RAW_REF]);
          } else {
            set(key, value);
          }
        }
        return out;
      });
      parsed[kind].push(resolved);
    }
  }

  let order = [];
  if (files.has(TABS_ORDER_FILE)) {
    referenced.add(TABS_ORDER_FILE);
    try {
      order = JSON.parse(files.get(TABS_ORDER_FILE).content);
      if (!Array.isArray(order) || order.some((id) => typeof id !== 'string')) throw new Error('expected an array of tab IDs');
    } catch (error) {
      issues.push({ path: TABS_ORDER_FILE, message: error.message });
      order = [];
    }
  }
  if (issues.length) throw new BuildError(issues);

  const tabs = new Map(parsed.tab.map((unit) => [unit[0].id, unit]));
  const orderedTabs = [];
  for (const id of order) if (tabs.has(id)) { orderedTabs.push(tabs.get(id)); tabs.delete(id); }
  orderedTabs.push(...[...tabs.values()].sort((a, b) => compareIds(a[0], b[0])));

  const flows = [];
  const seen = new Set();
  const push = (node) => {
    if (seen.has(node.id)) issues.push({ path: node.id, message: 'duplicate node ID' });
    seen.add(node.id);
    flows.push(node);
  };
  for (const unit of orderedTabs) push(unit[0]);
  for (const unit of parsed.subflow) for (const node of unit) push(node);
  for (const unit of parsed.config) for (const node of unit) push(node);
  for (const unit of orderedTabs) for (const node of unit.slice(1)) push(node);
  if (issues.length) throw new BuildError(issues);
  return { flows, referenced };
}

module.exports = { assemble, BuildError };
