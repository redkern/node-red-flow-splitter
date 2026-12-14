'use strict';

const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const kit = require('@redkern/node-red-kit');
const { createPodTerminationChecker } = require('./kubernetes.js');
const pkg = require('../package.json');
const { PLUGIN_ID, DOMAIN, LEGACY_PLUGIN_ID, DEFAULTS } = require('./constants.js');
const { Splitter, safeError } = require('./engine.js');
const { readSettings, settingsDisabled } = require('./settings.js');
const { resolveProject, loadProjectConfig } = require('./project.js');
const { reloadFromSrc } = require('./reload.js');
const { scanSrc } = require('./scan.js');
const { assemble } = require('./build.js');
const { compareFlows } = require('./verify.js');

const STATUS_TOPIC = 'redkern/splitter/status';
const AUDIT_LEVEL = 98;
const USER_MATCH_WINDOW_MS = 60_000;

function diffIds(diff) {
  if (!diff || diff.globalConfigChanged) return null;
  const ids = new Set();
  for (const field of ['added', 'changed', 'removed', 'rewired', 'flowChanged']) {
    const value = diff[field];
    if (Array.isArray(value)) for (const id of value) ids.add(String(id));
    else if (value && typeof value === 'object') for (const id of Object.keys(value)) ids.add(id);
  }
  return [...ids];
}

/**
 * Wires the engine into the Node-RED runtime using only the public plugin API
 * (RED.events, RED.log, RED.plugins, RED.comms, RED.nodes.eachNode,
 * RED.httpAdmin through kit). Never requires node-red itself (FS-STD-2).
 */
// Long enough for a reload (bounded wait for the queue plus the Admin API
// deploy) and a verify of a large src/ on EFS.
const HANDLER_TIMEOUT_MS = 90_000;
const RELOAD_IDLE_WAIT_MS = 20_000;
const RELOAD_POST_TIMEOUT_MS = 60_000;

/** When the plugin is off, the sidebar still learns why instead of guessing. */
function registerDisabledStatus(rk, reason) {
  const registry = rk.createRouteRegistry({
    method: 'GET',
    path: '/status',
    permission: rk.names.permRead,
    handler: async (_req, res) => res.json({ state: 'disabled', disabledReason: reason, version: pkg.version, drift: [] })
  });
  registry.add(PLUGIN_ID, true);
}

function start(RED) {
  const rk = kit.init(RED, { domain: DOMAIN, handlerTimeoutMs: HANDLER_TIMEOUT_MS });
  const p = rk.plugin({ id: PLUGIN_ID });
  const log = p.log;

  RED.plugins.registerPlugin(PLUGIN_ID, { type: PLUGIN_ID, version: pkg.version });

  if (!rk.enabled || settingsDisabled(RED)) {
    if (rk.disabledReason) {
      log.error(`disabled: ${rk.disabledReason.message} (REDKERN_SPLITTER_ENABLED must be true, false, 1 or 0)`, { key: rk.disabledReason.code });
      registerDisabledStatus(rk, { code: rk.disabledReason.code, message: `${rk.disabledReason.message}: REDKERN_SPLITTER_ENABLED must be true, false, 1 or 0` });
    } else {
      log.info('disabled (REDKERN_SPLITTER_ENABLED=false or redkern.splitter.enabled=false)');
      registerDisabledStatus(rk, { code: 'DISABLED', message: 'The plugin is switched off on this instance' });
    }
    return { disabled: true };
  }
  const parsed = readSettings(RED);
  if (!parsed.ok) {
    for (const issue of parsed.errors) log.error(`invalid setting ${issue.field}: ${issue.message}`, { key: issue.code });
    log.error('disabled because of invalid settings', { key: 'SETTINGS_INVALID' });
    registerDisabledStatus(rk, { code: 'SETTINGS_INVALID', message: parsed.errors.map((issue) => `${issue.field}: ${issue.message}`).join('; ') });
    return { disabled: true, errors: parsed.errors };
  }
  const settings = parsed.value;
  if (settings.role !== 'master') {
    const reason = { code: 'NOT_MASTER', message: 'Splitting is enabled only on the master pod; set REDKERN_SPLITTER_ROLE=master to enable it' };
    log.info(`disabled on ${settings.role} pod; project writes are master-only`);
    registerDisabledStatus(rk, reason);
    return { disabled: true, role: settings.role };
  }
  const limiter = kit.createLimiter({ concurrency: settings.concurrency, maxQueue: Number.MAX_SAFE_INTEGER });

  // The comms channel only says "something changed"; the sidebar then reads
  // the full status through the permission-checked route (FS-SEC-1).
  let lastPublished = null;
  const publish = (status) => {
    const ping = {
      state: status.state,
      stateSha256: status.stateSha256 || null,
      at: status.lastPass?.at || null,
      drift: (status.drift || []).length,
      error: status.lastError?.code || null,
      lock: status.lockOwner?.host || null
    };
    const text = JSON.stringify(ping);
    if (text === lastPublished) return;
    lastPublished = text;
    try { RED.comms?.publish?.(STATUS_TOPIC, ping, true); } catch { /* editor not running */ }
  };

  const engine = new Splitter({
    host: process.env.POD_NAME || os.hostname(),
    podIdentity: {
      ...(process.env.POD_NAME ? { podName: process.env.POD_NAME } : {}),
      ...(process.env.POD_NAMESPACE ? { podNamespace: process.env.POD_NAMESPACE } : {}),
      ...(process.env.POD_UID ? { podUid: process.env.POD_UID } : {})
    },
    canRecoverStale: createPodTerminationChecker(),
    log,
    generator: `${pkg.name}@${pkg.version}`,
    settings: { ...DEFAULTS, ...settings },
    limiter,
    onStatus: publish,
    // FS-AUD-5: structured copy of every audit record for Loki.
    mirrorAudit: (record) => log.info(JSON.stringify({ audit: record }))
  });

  // FS-AUD-4: the deploying user comes from Node-RED's own audit event.
  const pendingUsers = [];
  const logHandler = new EventEmitter();
  logHandler.on('log', (msg) => {
    if (!msg || msg.level !== AUDIT_LEVEL || msg.event !== 'flows.set') return;
    pendingUsers.push({ user: msg.user?.username || (msg.user ? 'unknown' : 'anonymous'), type: msg.type, at: Date.now() });
    if (pendingUsers.length > 20) pendingUsers.shift();
  });
  if (typeof RED.log?.addHandler === 'function') RED.log.addHandler(logHandler);
  else log.warn('RED.log.addHandler is not available; audit records fall back to the state hash', { key: 'AUDIT_USER_UNAVAILABLE' });
  const takeUser = () => {
    const now = Date.now();
    while (pendingUsers.length && now - pendingUsers[0].at > USER_MATCH_WINDOW_MS) pendingUsers.shift();
    return pendingUsers.shift()?.user || null;
  };

  const state = { first: true, legacy: false, notStarted: false, lastFlows: null, lastRev: null, lastStartedRev: null, lastDeployRev: null, chain: Promise.resolve() };

  let projectKey = null;
  let lastLoaded = null;

  // Size and mtime of the flow file when the flows of a request were read:
  // a pass never writes flows that are older than the shared flow file.
  async function flowFileStamp() {
    try {
      const project = await resolveProject(RED, settings.projectDir);
      const stat = await fs.stat(path.join(project.dir, project.flowFile));
      return { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      return null;
    }
  }
  // Taken before Node-RED reads the flows at startup (plugins load first).
  const startupStamp = flowFileStamp();
  async function prepareProject() {
    // FS-PERF-1: re-read project files only when the active project changes.
    let active = null;
    try { active = RED.settings.get?.('projects')?.activeProject || null; } catch { active = null; }
    const key = JSON.stringify([RED.settings.userDir, RED.settings.flowFile, active, settings.projectDir]);
    if (key === projectKey && lastLoaded) return lastLoaded;
    const project = await resolveProject(RED, settings.projectDir);
    const loaded = await loadProjectConfig(project.dir);
    for (const warning of loaded.warnings) log.warn(warning, { key: 'PROJECT_CONFIG' });
    const current = engine.project;
    const changed = !current || current.dir !== project.dir || current.config.destinationFolder !== loaded.config.destinationFolder;
    if (changed && current) log.info(`active project changed to ${project.project || project.dir}; re-initialising`);
    await engine.setProject({ ...project, config: loaded.config, legacyConfig: loaded.legacy, configToWrite: loaded.toWrite });
    projectKey = key;
    lastLoaded = { ...loaded, legacy: null };
    return loaded;
  }

  function onFlowsStarted(event, { fallback = false } = {}) {
    const flows = event?.config?.flows;
    if (!Array.isArray(flows)) return;
    if (!fallback) state.notStarted = false;
    const boot = state.first;
    state.first = false;
    // FS-SPL-2: full and reload deploys process every unit.
    const ids = boot || event.type === 'full' || event.type === 'reload' ? null : diffIds(event.diff);
    const request = {
      flows,
      rev: event.config.rev || null,
      type: event.type || 'full',
      diffIds: ids,
      full: !ids,
      boot,
      user: boot ? null : takeUser()
    };
    state.lastFlows = flows;
    state.lastRev = request.rev;
    state.lastStartedRev = request.rev;
    // FS-SPL-1: the handler only chains work; the deploy never waits for it.
    // Every link catches its own failure so one bad event can't stop the chain.
    state.chain = state.chain.catch(() => {}).then(async () => {
      if (boot && RED.plugins.get?.(LEGACY_PLUGIN_ID)) {
        state.legacy = true;
        engine.setStatus({ state: 'error', legacy: true, lastError: { code: 'LEGACY_PLUGIN_PRESENT', message: `${LEGACY_PLUGIN_ID} is installed; remove it before using ${pkg.name}` } });
        log.error(`${LEGACY_PLUGIN_ID} is installed in the same Node-RED; both plugins must not write the same project. Splitting is off.`, { key: 'LEGACY_PLUGIN_PRESENT' });
      }
      if (state.legacy) return;
      const loaded = await prepareProject();
      request.flowsStamp = boot ? await startupStamp : await flowFileStamp();
      engine.lastRequest = { flows, rev: request.rev, type: 'full' };
      // Section 8 step 2: first run on a project of the old plugin.
      engine.enqueue({ ...request, migration: Boolean(loaded.legacy), full: request.full || Boolean(loaded.legacy) });
    }).catch((error) => {
      engine.setStatus({ state: 'error', lastError: safeError(error) });
      log.error(`cannot process the deploy: ${error.message}`, { key: 'FLOWS_STARTED' });
      // The next event re-reads the project from scratch.
      projectKey = null;
    });
    p.track(state.chain, { label: 'flows:started', key: 'FLOWS_STARTED' });
  }

  // Deploys that do not start flows (runtime stopped, safe mode, missing
  // node types) emit no flows:started; Node-RED signals them with a
  // runtime-state event. Use the active config then so no change is missed
  // (goal 2).
  function fallbackFromActiveConfig() {
    if (state.legacy || !state.notStarted || !state.lastDeployRev || state.lastDeployRev === state.lastStartedRev) return;
    const flows = [];
    try {
      RED.nodes.eachNode((node) => flows.push(node));
    } catch (error) {
      log.warn(`cannot read the active configuration: ${error.message}`, { key: 'EACH_NODE' });
      return;
    }
    if (!flows.length) return;
    onFlowsStarted({ config: { flows, rev: state.lastDeployRev }, type: 'full', diff: null }, { fallback: true });
  }
  function onRuntimeEvent(event) {
    if (event?.id === 'runtime-state') {
      const payload = event.payload || {};
      const notStarted = ['stop', 'safe'].includes(payload.state) || ['missing-types', 'missing-modules', 'safe-mode'].includes(payload.error);
      if (notStarted) {
        state.notStarted = true;
        setImmediate(fallbackFromActiveConfig);
      }
    } else if (event?.id === 'runtime-deploy') {
      state.lastDeployRev = event.payload?.revision || null;
      if (state.notStarted) setImmediate(fallbackFromActiveConfig);
    }
  }

  RED.events.on('flows:started', onFlowsStarted);
  RED.events.on('runtime-event', onRuntimeEvent);

  // FS-SEC-1: admin routes through the kit registry with explicit permissions.
  const routes = [];
  routes.push(rk.createRouteRegistry({
    method: 'GET',
    path: '/status',
    permission: rk.names.permRead,
    handler: async (_req, res) => {
      const status = engine.getStatus();
      const owner = engine.lock ? await engine.lock.owner().catch(() => null) : null;
      res.json({ ...status, project: status.project ? { project: status.project.project, flowFile: status.project.flowFile, srcDir: status.project.srcDir } : null, lockOwner: owner, version: pkg.version });
    }
  }));
  routes.push(rk.createRouteRegistry({
    method: 'GET',
    path: '/verify',
    permission: rk.names.permRead,
    handler: async (_req, res) => {
      if (!engine.project) throw new kit.PublicError(409, 'Not initialised yet', { code: 'NOT_READY' });
      // One scan inside the queue: drift against the manifest, then src/
      // against the flows this instance runs.
      const { drift, scan, pendingWork } = await engine.rescan({ keepContent: Boolean(state.lastFlows) });
      let comparison = null;
      if (state.lastFlows) {
        try {
          comparison = compareFlows(assemble(scan.files).flows, state.lastFlows, { ignorePositionChanges: engine.project.config.ignorePositionChanges });
        } catch (error) {
          comparison = { equal: false, error: safeError(error) };
        }
      }
      res.json({ ok: !pendingWork && drift.length === 0 && (comparison ? comparison.equal : true), drift, comparison, pendingWork });
    }
  }));
  routes.push(rk.createRouteRegistry({
    method: 'POST',
    path: '/reload',
    permission: rk.names.permWrite,
    handler: async (req, res) => {
      // FS-REL-1: off unless REDKERN_SPLITTER_RELOAD_ENABLED=true.
      if (!settings.reloadEnabled) throw new kit.PublicError(403, 'Reload is disabled on this instance', { code: 'RELOAD_DISABLED' });
      if (!engine.project) throw new kit.PublicError(409, 'Not initialised yet', { code: 'NOT_READY' });
      if (engine.project.config.ignorePositionChanges) log.warn('Reloading from src/ may restore outdated node positions', { key: 'STALE_POSITIONS_RELOAD' });
      // Bounded wait: a reload never fires after the caller has given up.
      const idle = await engine.waitIdle(RELOAD_IDLE_WAIT_MS);
      if (!idle) throw new kit.PublicError(409, 'A split pass is still running or waiting for the lock; retry later', { code: 'BUSY' });
      if (req.signal?.aborted) return;
      const tokenHeader = typeof RED.settings?.adminAuth?.tokenHeader === 'string' ? RED.settings.adminAuth.tokenHeader.toLowerCase() : null;
      const forward = {};
      if (req.headers?.authorization) forward.authorization = req.headers.authorization;
      if (tokenHeader && req.headers?.[tokenHeader]) forward[tokenHeader] = req.headers[tokenHeader];
      let result;
      try {
        result = await reloadFromSrc({ fsx: engine.fsx, RED, headers: forward, rev: state.lastRev, timeoutMs: RELOAD_POST_TIMEOUT_MS, signal: req.signal });
      } catch (error) {
        if (error.code === 'BUILD_FAILED') throw new kit.PublicError(422, 'src/ cannot be built', { code: 'BUILD_FAILED' });
        throw error;
      }
      if (result.status !== 200) {
        if (result.status === 409) throw new kit.PublicError(409, 'Flows changed meanwhile; retry', { code: 'VERSION_MISMATCH' });
        if (result.status === 401 || result.status === 403) throw new kit.PublicError(result.status, 'Admin API refused the deploy', { code: 'ADMIN_API_DENIED' });
        throw new kit.PublicError(502, 'Admin API deploy failed', { code: 'ADMIN_API_FAILED' });
      }
      // The deploy itself is split like any other (Node-RED type "full", user
      // from flows.set); this record ties the rev to the reload from src/.
      p.track(engine.enqueueAudit({ event: 'reload', flowsRev: result.rev, nodes: result.nodes }), { label: 'reload audit' });
      res.json({ ok: true, rev: result.rev, nodes: result.nodes });
    }
  }));
  for (const registry of routes) registry.add(PLUGIN_ID, engine);

  return {
    engine,
    settings,
    state,
    async close() {
      RED.events.removeListener('flows:started', onFlowsStarted);
      RED.events.removeListener('runtime-event', onRuntimeEvent);
      if (typeof RED.log?.removeHandler === 'function') RED.log.removeHandler(logHandler);
      for (const registry of routes) registry.remove(PLUGIN_ID);
      await engine.close();
    }
  };
}

module.exports = { start, diffIds, STATUS_TOPIC };
