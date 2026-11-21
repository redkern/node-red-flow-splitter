'use strict';

const { MANAGED_DIRS } = require('./constants.js');
const { indexFlows, unitBases, renderUnit } = require('./split.js');

// Section 8: migration from @yroshcha/node-red-contrib-flow-splitter-extended
// 1.3.x. Files are moved with rename() so Git shows renames, not delete+add.

/**
 * Uses the old per-folder .manifest.json files (written by 1.3.x next to the
 * extracted code) to move every extracted file to its new name with rename(),
 * so the content keeps its Git history. Old top-level files are left to the
 * normal full pass (JSON) or removed here (YAML and stray code files), and the
 * old .manifest.json files are deleted.
 * @param {{ fsx: import('./fsops.js').FsOps, flows: any[], extractCode: boolean }} options
 * @returns {Promise<{ renames: Array<{ from: string, to: string }>, deletes: string[], rmdirs: string[] }>}
 */
async function planLegacyMigration({ fsx, flows, extractCode }) {
  const renames = [];
  const deletes = [];
  const rmdirs = [];
  const index = indexFlows(flows);
  const bases = unitBases(index.units);
  const refsByUnit = new Map();
  const refsFor = (key) => {
    if (!refsByUnit.has(key)) {
      const refs = [];
      renderUnit(index.units.get(key), bases.get(key), { extractCode, refs });
      refsByUnit.set(key, refs);
    }
    return refsByUnit.get(key);
  };
  const readdir = async (rel) => {
    try {
      return await fsx.readdir(rel);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  const targets = new Set();
  for (const top of MANAGED_DIRS) {
    const level1 = await readdir(top);
    const folders = [top, ...level1.filter((e) => e.isDirectory()).map((e) => `${top}/${e.name}`)];
    for (const folder of folders) {
      const entries = folder === top ? level1 : await readdir(folder);
      const names = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
      if (!names.has('.manifest.json')) continue;
      let manifest = {};
      try { manifest = JSON.parse(await fsx.readText(`${folder}/.manifest.json`)) || {}; } catch { manifest = {}; }
      for (const [nodeId, item] of Object.entries(manifest)) {
        if (!item || typeof item.fileName !== 'string') continue;
        const key = index.nodeUnit.get(nodeId);
        if (!key) continue;
        const refs = refsFor(key);
        const codeKey = item.isVue ? 'format' : item.isTemplateNode ? 'template' : 'func';
        const pairs = [
          [`${item.fileName}.${item.codeExt}`, codeKey],
          [`${item.fileName}.initialize.js`, 'initialize'],
          [`${item.fileName}.finalize.js`, 'finalize'],
          [`${item.fileName}.info.md`, 'info']
        ];
        for (const [oldName, refKey] of pairs) {
          const ref = refs.find((r) => r.nodeId === nodeId && r.key === refKey);
          const from = `${folder}/${oldName}`;
          if (!names.has(oldName) || !ref || targets.has(ref.rel) || from === ref.rel) continue;
          targets.add(ref.rel);
          renames.push({ from, to: ref.rel });
          names.delete(oldName);
        }
      }
      deletes.push(`${folder}/.manifest.json`);
      if (folder !== top) rmdirs.push(folder);
    }
    // Old YAML unit files and stray extracted files directly in the top folder.
    for (const entry of level1) {
      if (entry.isFile() && !entry.name.endsWith('.json') && !entry.name.startsWith('.rks-tmp-') && entry.name !== '.manifest.json') {
        const rel = `${top}/${entry.name}`;
        if (!renames.some((r) => r.from === rel)) deletes.push(rel);
      }
    }
  }
  return { renames, deletes, rmdirs };
}

module.exports = { planLegacyMigration };
