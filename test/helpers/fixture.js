'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Splitter } = require('../../lib/engine.js');
const { createLimiter } = require('@redkern/node-red-kit');

function hex(n, width = 16) {
  return n.toString(16).padStart(width, '0');
}

/**
 * Reference project of section 6: 300 tabs, 30 350 nodes, 3 000 functions
 * (300 tabs + 30 000 tab nodes + 50 global config nodes).
 */
function makeFlows({ tabs = 300, nodesPerTab = 100, functionsPerTab = 10, configs = 50, subflows = 0 } = {}) {
  const flows = [];
  let seq = 1;
  const id = () => createHash('sha256').update(`node-${seq++}`).digest('hex').slice(0, 16);
  const configIds = [];
  for (let c = 0; c < configs; c += 1) {
    const cid = id();
    configIds.push(cid);
    flows.push({ id: cid, type: 'mqtt-broker', name: `Broker ${c}`, broker: 'localhost', port: '1883' });
  }
  const tabIds = [];
  for (let t = 0; t < tabs; t += 1) {
    const tid = id();
    tabIds.push(tid);
    flows.push({ id: tid, type: 'tab', label: `Лояльність ${t}`, disabled: false, info: '', env: [] });
  }
  const subflowIds = [];
  for (let s = 0; s < subflows; s += 1) {
    const sid = id();
    subflowIds.push(sid);
    flows.push({ id: sid, type: 'subflow', name: `Retry wrapper ${s}`, info: '', in: [{ x: 50, y: 30, wires: [] }], out: [] });
    flows.push({ id: id(), type: 'function', z: sid, name: 'retry', func: 'return msg;', outputs: 1, x: 200, y: 50, wires: [[]] });
  }
  for (let t = 0; t < tabs; t += 1) {
    const tid = tabIds[t];
    const ids = [];
    for (let n = 0; n < nodesPerTab; n += 1) ids.push(id());
    for (let n = 0; n < nodesPerTab; n += 1) {
      const next = n + 1 < nodesPerTab ? [[ids[n + 1]]] : [[]];
      if (n < functionsPerTab) {
        flows.push({ id: ids[n], type: 'function', z: tid, name: `Calc bonus ${n}`, func: `// tab ${t} fn ${n}\nmsg.payload = (msg.payload || 0) + ${n};\nreturn msg;`, outputs: 1, timeout: 0, noerr: 0, initialize: n === 0 ? '// init\n' : '', finalize: '', libs: [], x: 100 + n * 10, y: 40 + n * 20, wires: next });
      } else {
        flows.push({ id: ids[n], type: 'change', z: tid, name: '', rules: [{ t: 'set', p: 'topic', pt: 'msg', to: `t${n}`, tot: 'str' }], broker: configIds[n % Math.max(1, configs)], x: 300 + n, y: 60 + n * 20, wires: next });
      }
    }
  }
  return flows;
}

async function tempProject(baseDir = os.tmpdir()) {
  const dir = await fs.mkdtemp(path.join(baseDir, 'rk-split-'));
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'p', 'node-red': { settings: { flowFile: 'flows.json' } } }));
  return dir;
}

function silentLog() {
  const lines = [];
  const make = (level) => (message) => lines.push({ level, message: String(message?.message || message) });
  return { lines, error: make('error'), warn: make('warn'), info: make('info'), debug: make('debug') };
}

function makeEngine(dir, { host = 'pod-a', settings = {}, config = {}, legacyConfig = null, configToWrite = null, log = silentLog() } = {}) {
  const limiter = createLimiter({ concurrency: settings.concurrency || 8, maxQueue: Number.MAX_SAFE_INTEGER });
  const engine = new Splitter({ host, log, generator: 'test', settings, limiter });
  engine.setProject({ dir, flowFile: 'flows.json', project: null, config: { destinationFolder: 'src', fileFormat: 'json', extractCode: true, ...config }, legacyConfig, configToWrite });
  return { engine, log };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function listFiles(root) {
  const out = [];
  const walk = async (rel) => {
    let entries;
    try { entries = await fs.readdir(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(child);
      else out.push(child);
    }
  };
  await walk('');
  return out.sort();
}

async function snapshot(root) {
  const files = await listFiles(root);
  const map = new Map();
  for (const rel of files) map.set(rel, await fs.readFile(path.join(root, rel), 'utf8'));
  return map;
}

module.exports = { makeFlows, tempProject, makeEngine, silentLog, clone, listFiles, snapshot, hex };
