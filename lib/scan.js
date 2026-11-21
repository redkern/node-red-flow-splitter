'use strict';

const { MANAGED_DIRS, TABS_ORDER_FILE, TMP_PREFIX, META_DIR } = require('./constants.js');
const { sha256 } = require('./naming.js');

/**
 * Reads the managed part of src/ once (FS-BOOT-1). Only tabs/, subflows/,
 * config-nodes/ (two levels) and tabs-order.json belong to the plugin; any
 * other file in src/ is left alone. Symbolic links are never followed
 * (FS-SEC-2).
 * @param {import('./fsops.js').FsOps} fsx
 * @param {{ keepContent?: boolean, signal?: AbortSignal }} [options]
 */
async function scanSrc(fsx, { keepContent = false, signal } = {}) {
  const files = new Map();
  const tmpFiles = [];
  const ignored = [];
  const dirs = new Set();
  const exists = await fsx.isDir('');
  if (!exists) return { exists: false, files, tmpFiles, ignored, dirs };

  let count = 0;
  const readOne = async (rel) => {
    const buf = await fsx.readFile(rel);
    // Hashing is synchronous: give timers a turn regularly (FS-PERF-5).
    count += 1;
    if ((count & 31) === 0) await new Promise((resolve) => setImmediate(resolve));
    files.set(rel, { sha: sha256(buf), content: keepContent ? buf.toString('utf8') : undefined });
  };

  const rootEntries = await fsx.readdir('');
  const tasks = [];
  for (const entry of rootEntries) {
    if (entry.name === TABS_ORDER_FILE && entry.isFile()) tasks.push(readOne(entry.name));
    else if (entry.name.startsWith(TMP_PREFIX)) tmpFiles.push(entry.name);
  }
  for (const top of MANAGED_DIRS) {
    if (!rootEntries.some((entry) => entry.name === top && entry.isDirectory())) continue;
    dirs.add(top);
    const level1 = await fsx.readdir(top);
    for (const entry of level1) {
      const rel = `${top}/${entry.name}`;
      if (entry.name.startsWith(TMP_PREFIX)) { tmpFiles.push(rel); continue; }
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) { ignored.push({ path: rel, reason: 'symlink' }); continue; }
      if (entry.isFile()) {
        if (entry.name.endsWith('.json')) tasks.push(readOne(rel));
        else ignored.push({ path: rel, reason: 'unexpected' });
      } else if (entry.isDirectory()) {
        dirs.add(rel);
        tasks.push(fsx.readdir(rel).then((level2) => Promise.all(level2.map((child) => {
          const childRel = `${rel}/${child.name}`;
          if (child.name.startsWith(TMP_PREFIX)) { tmpFiles.push(childRel); return undefined; }
          if (child.name.startsWith('.')) return undefined;
          if (child.isSymbolicLink()) { ignored.push({ path: childRel, reason: 'symlink' }); return undefined; }
          if (!child.isFile()) { ignored.push({ path: childRel, reason: 'unexpected' }); return undefined; }
          return readOne(childRel);
        }))));
      }
    }
    if (signal?.aborted) throw Object.assign(new Error('scan aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
  }
  await Promise.all(tasks);
  return { exists: true, files, tmpFiles, ignored, dirs, metaDir: META_DIR };
}

module.exports = { scanSrc };
