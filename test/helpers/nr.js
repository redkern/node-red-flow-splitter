'use strict';

const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const bcrypt = require('bcryptjs');

const ROOT = path.resolve(__dirname, '..', '..');
const PASSWORD = 'test-password-123';
const HASH = bcrypt.hashSync(PASSWORD, 4);

async function makeUserDir({ flows = [], legacyPlugin = false, files = {} } = {}) {
  const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rk-nr-'));
  await fs.mkdir(path.join(userDir, 'node_modules', '@redkern'), { recursive: true });
  await fs.symlink(ROOT, path.join(userDir, 'node_modules', '@redkern', 'node-red-flow-splitter'), 'dir');
  await fs.writeFile(path.join(userDir, 'flows.json'), JSON.stringify(flows));
  await fs.writeFile(path.join(userDir, 'package.json'), JSON.stringify({ name: 'nr-user', version: '0.0.0' }));
  if (legacyPlugin) {
    const dir = path.join(userDir, 'node_modules', 'node-red-contrib-flow-splitter-extended');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'node-red-contrib-flow-splitter-extended', version: '1.3.2', 'node-red': { plugins: { 'node-red-contrib-flow-splitter-extended': 'index.js' } } }));
    await fs.writeFile(path.join(dir, 'index.js'), "module.exports = (RED) => { RED.plugins.registerPlugin('node-red-contrib-flow-splitter-extended', {}); };");
  }
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(userDir, rel)), { recursive: true });
    await fs.writeFile(path.join(userDir, rel), content);
  }
  return userDir;
}

async function startNodeRed({ userDir, env = {}, settings = {}, projects = false, adminAuth = true, logLevel, staticReadToken }) {
  const child = fork(path.join(__dirname, 'nr-server.js'), [JSON.stringify({ userDir, settings, projects, adminAuth, logLevel, staticReadToken, passwordHash: HASH })], {
    env: { ...process.env, REDKERN_SPLITTER_ROLE: 'master', ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Node-RED did not start:\n${output}`)), 30_000);
    child.on('message', (msg) => { if (msg.ready) { clearTimeout(timer); resolve(msg.port); } });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Node-RED exited ${code}:\n${output}`)); });
  });
  const base = `http://127.0.0.1:${port}`;
  const tokens = {};
  async function request(method, rel, { body, user, headers = {} } = {}) {
    const h = { ...headers };
    if (user) {
      if (!tokens[user]) {
        const res = await fetch(`${base}/auth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: 'node-red-admin', grant_type: 'password', scope: user === 'admin' ? '*' : 'read', username: user, password: PASSWORD })
        });
        tokens[user] = (await res.json()).access_token;
      }
      h.authorization = `Bearer ${tokens[user]}`;
    }
    if (body !== undefined) h['content-type'] = 'application/json';
    const res = await fetch(`${base}${rel}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json, text };
  }
  async function deploy(flows, type = 'full', user = 'admin') {
    const current = await request('GET', '/flows', { user, headers: { 'node-red-api-version': 'v2' } });
    const res = await request('POST', '/flows', { user, body: { flows, rev: current.json.rev }, headers: { 'node-red-api-version': 'v2', 'node-red-deployment-type': type } });
    if (res.status !== 200) throw new Error(`deploy failed ${res.status} ${res.text}`);
    return res.json.rev;
  }
  async function waitStatus(predicate, timeoutMs = 10_000) {
    const until = Date.now() + timeoutMs;
    let last;
    while (Date.now() < until) {
      last = await request('GET', '/redkern/splitter/status', { user: 'admin' });
      if (last.status === 200 && predicate(last.json)) return last.json;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`status condition not met: ${JSON.stringify(last && last.json)}\n${output}`);
  }
  return {
    port,
    base,
    request,
    deploy,
    waitStatus,
    emit(event, payload) { child.send({ emit: event, payload }); },
    output: () => output,
    async stop() {
      if (child.exitCode !== null) return;
      const exited = new Promise((resolve) => child.on('exit', resolve));
      child.send({ stop: true });
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(timer);
    }
  };
}

module.exports = { makeUserDir, startNodeRed, PASSWORD };
