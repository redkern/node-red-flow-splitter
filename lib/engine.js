'use strict';

const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { randomBytes } = require('node:crypto');
const {
  MANIFEST_FILE, TABS_ORDER_FILE, UNIT_DIRS, DEFAULTS, FORMAT_VERSION
} = require('./constants.js');
const { FsOps } = require('./fsops.js');
const { scanSrc } = require('./scan.js');
const { sha256 } = require('./naming.js');
const { hasCanvasPosition } = require('./canonical.js');
const { indexFlowsAsync, unitBases, unitPaths, renderUnit, renderTabsOrder, layoutFingerprint } = require('./split.js');
const { renderManifest, parseManifest, stateHash } = require('./manifest.js');
const { compareWithManifest } = require('./verify.js');
const { SplitLock } = require('./lock.js');
const { AuditLog } = require('./audit.js');
const { gitattributesUpdate, metadataAttributesUpdate } = require('./project.js');
const { planLegacyMigration } = require('./migrate.js');

const META_IGNORE = '.redkern-splitter/.gitignore';
const META_IGNORE_CONTENT = 'lock\nlock.*\n';
const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

function sortStrings(list) {
  return [...list].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function dirOf(rel) {
  return rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
}

/**
 * The splitting engine. Independent of the Node-RED runtime so the CLI and the
 * tests drive the very same code path as the plugin.
 */
class Splitter {
  /**
   * @param {{
   *   host: string,
   *   log: { error: Function, warn: Function, info: Function, debug: Function },
   *   generator: string,
   *   settings?: Partial<typeof DEFAULTS>,
   *   limiter?: { run: Function },
  *   podIdentity?: object,
  *   canRecoverStale?: (owner: object) => Promise<boolean>,
   *   now?: () => number,
   *   onStatus?: (status: object) => void,
   *   mirrorAudit?: (record: object) => void
   * }} options
   */
  constructor(options) {
    this.host = options.host;
    this.log = options.log;
    this.generator = options.generator;
    this.settings = { ...DEFAULTS, ...(options.settings || {}) };
    this.limiter = options.limiter;
    this.podIdentity = options.podIdentity || {};
    this.canRecoverStale = options.canRecoverStale;
    this.now = options.now || Date.now;
    this.onStatus = options.onStatus || (() => {});
    this.mirrorAudit = options.mirrorAudit || (() => {});
    this.project = null;
    this.ready = null;
    this.queue = { running: null, pending: null, jobs: [], retryTimer: null, retryDelay: 1000 };
    this.switching = false;
    this.invalidReported = null;
    this.closed = false;
    this.pendingAudit = [];
    this.status = { state: 'idle', drift: [], lastPass: null, lastError: null, lockOwner: null, stateSha256: null, legacy: false };
    this.resetCache();
  }

  resetCache() {
    this.cache = {
      loaded: false,
      disk: new Map(), // rel -> sha of what is on disk
      expected: new Map(), // rel -> sha the plugin intends (manifest)
      manifestRaw: null,
      manifest: null,
      units: new Map(), // unitKey -> { base, files: Set<rel>, fp }
      pathUnit: new Map(),
      nodeUnit: new Map(),
      positions: new Map(),
      drift: new Map(), // rel -> kind
      tmpFiles: [],
      gitattributes: null,
      needFull: true
    };
  }

  /**
   * Points the engine at a project directory (FS-PRJ-1) and starts the boot
   * scan (FS-BOOT-1). Calling it again with another project re-initialises.
   * @param {{ dir: string, flowFile: string, project: string | null, config: object, legacyConfig?: object | null, configToWrite?: string | null }} project
   */
  async setProject(project) {
    if (this.project && this.project.dir === project.dir && this.project.config.destinationFolder === project.config.destinationFolder) {
      this.project = { ...this.project, ...project };
      return this.ready;
    }
    if (this.project) {
      // Never let a pass of the old project run against the new one: stop
      // starting passes, let the running one finish, drop what was queued for
      // the old project (its next start finds flows.json newer than the
      // manifest, FS-BOOT-2) and release its lock.
      this.switching = true;
      try {
        if (this.queue.running) await this.queue.running.catch(() => {});
        this.queue.pending = null;
        if (this.queue.retryTimer) clearTimeout(this.queue.retryTimer);
        this.queue.retryTimer = null;
        if (this.lock) await this.lock.release().catch(() => {});
        // Records about the old project go into its own audit log when its
        // lock is free; otherwise they stay in the structured log only.
        if (this.pendingAudit.length) {
          const flushed = await this.flushAuditOnly().catch(() => ({ retry: true }));
          if (flushed?.retry) {
            for (const item of this.pendingAudit) this.mirrorAudit({ ...item.record, unwritten: 'project switched while src/ was locked' });
          }
          this.pendingAudit = [];
        }
        for (const job of this.queue.jobs.splice(0)) job.reject(Object.assign(new Error('project switched'), { code: 'PROJECT_SWITCHED' }));
      } finally {
        this.switching = false;
      }
    }
    this.project = project;
    this.srcAbs = path.resolve(project.dir, project.config.destinationFolder);
    this.fsx = new FsOps(this.srcAbs, { limiter: this.limiter });
    this.pfs = new FsOps(project.dir, { limiter: this.limiter });
    this.lock = new SplitLock(this.fsx, {
      host: this.host,
      staleMs: this.settings.lockStaleMs,
      refreshMs: this.settings.lockRefreshMs,
      podIdentity: this.podIdentity,
      canRecoverStale: this.canRecoverStale,
      now: this.now,
      onEvent: (event) => this.onLockEvent(event)
    });
    this.audit = new AuditLog(this.fsx, { maxBytes: this.settings.auditMaxBytes, keep: this.settings.auditKeep, mirror: this.mirrorAudit });
    this.resetCache();
    this.ready = this.loadFromDisk().catch((error) => {
      this.setStatus({ state: 'error', lastError: safeError(error) });
      this.log.error(`Initial scan of ${project.config.destinationFolder}/ failed: ${error.message}`, { key: 'SCAN_FAILED' });
    });
    this.resolveIdle();
    this.kick();
    return this.ready;
  }

  /** FS-BOOT-1: one asynchronous read of src/, no writes. */
  async loadFromDisk({ origin = 'startup', keepContent = false, audit = true } = {}) {
    this.statusBeforeScan = this.status.state === 'scanning' ? 'idle' : this.status.state;
    this.setStatus({ state: 'scanning' });
    const started = performance.now();
    this.fsx.forgetAllDirs();
    this.pfs.forgetAllDirs();
    const scan = await scanSrc(this.fsx, { keepContent: keepContent || this.project.config.ignorePositionChanges });
    const manifestRaw = await this.fsx.readText(MANIFEST_FILE);
    const gitattributes = await this.pfs.readText('.gitattributes');
    this.cache.metaIgnore = await this.fsx.readText(META_IGNORE);
    await yieldLoop();
    this.cache.disk = new Map([...scan.files].map(([rel, entry]) => [rel, entry.sha]));
    this.cache.tmpFiles = scan.tmpFiles;
    this.cache.manifestRaw = manifestRaw;
    this.cache.gitattributes = gitattributes;
    await yieldLoop();
    const manifest = parseManifest(manifestRaw);
    await yieldLoop();
    this.cache.manifest = manifest && !manifest.invalid ? manifest : null;
    if (manifest?.invalid) this.log.warn('manifest.json is not valid; the next pass rewrites it', { key: 'MANIFEST_INVALID' });
    if (this.cache.manifest && this.cache.manifest.formatVersion !== FORMAT_VERSION) {
      this.log.warn(`manifest formatVersion ${this.cache.manifest.formatVersion} differs from ${FORMAT_VERSION}`, { key: 'FORMAT_VERSION' });
    }
    this.cache.expected = new Map(Object.entries(this.cache.manifest?.files || {}));
    this.cache.positions = new Map();
    if (this.project.config.ignorePositionChanges) {
      const duplicates = new Set();
      for (const [rel, entry] of scan.files) {
        if (!/^(tabs|subflows|config-nodes)\/[^/]+\.json$/.test(rel)) continue;
        if (this.cache.expected.get(rel) !== entry.sha) {
          this.log.warn(`Cannot preserve positions from unverified ${rel}; current positions will be used`, { key: 'POSITION_BASELINE_UNVERIFIED' });
          continue;
        }
        let nodes;
        try {
          nodes = JSON.parse(entry.content);
          if (!Array.isArray(nodes)) throw new Error('expected an array');
        } catch (error) {
          throw Object.assign(new Error(`Cannot read position baseline ${rel}: ${error.message}`), { code: 'POSITION_BASELINE_INVALID' });
        }
        for (const node of nodes) {
          if (!node || typeof node.id !== 'string' || !hasCanvasPosition(node)) continue;
          if (duplicates.has(node.id)) continue;
          if (this.cache.positions.has(node.id)) {
            this.cache.positions.delete(node.id);
            duplicates.add(node.id);
            this.log.warn(`Duplicate position baseline for node ${node.id}; current position will be used`, { key: 'POSITION_BASELINE_DUPLICATE' });
          } else {
            this.cache.positions.set(node.id, { type: node.type, x: node.x, y: node.y });
          }
        }
      }
    }
    this.cache.drift = new Map();
    await yieldLoop();
    if (this.cache.manifest) {
      for (const item of compareWithManifest(scan.files, this.cache.manifest.files)) this.cache.drift.set(item.path, item.kind);
    }
    this.cache.loaded = true;
    this.cache.needFull = true;
    this.reportDrift(origin, { audit });
    this.setStatus({
      state: origin === 'startup' ? (this.cache.drift.size ? 'drift' : 'idle') : this.statusBeforeScan,
      stateSha256: this.cache.manifest?.stateSha256 || null,
      scan: { files: scan.files.size, ms: Math.round(performance.now() - started), ignored: scan.ignored }
    });
    return scan;
  }

  reportDrift(origin, { audit = true } = {}) {
    const drift = [...this.cache.drift].map(([rel, kind]) => ({ path: rel, kind }));
    if (!drift.length) {
      this.status.drift = [];
      return;
    }
    // FS-DRIFT-2: error in the log; the audit record follows under the lock.
    this.log.error(`Drift in ${this.project.config.destinationFolder}/: ${drift.map((item) => `${item.path} (${item.kind})`).join(', ')}`, { key: 'DRIFT' });
    const driftKey = sha256(JSON.stringify(drift.map((item) => [item.path, item.kind, this.cache.disk.get(item.path) || null])));
    if (audit) this.queueAudit({ event: 'drift', origin, policy: this.settings.onDrift, driftKey, paths: drift }, { dedupeKey: driftKey });
    this.status.drift = drift;
  }

  onLockEvent(event) {
    this.log.warn(`Lock event ${event.event}${event.previousHost ? ` (previous owner ${event.previousHost})` : ''}${event.currentHost ? ` (current owner ${event.currentHost})` : ''}`, { key: `LOCK_${event.event}` });
    this.queueAudit(event);
  }

  queueAudit(record, { dedupeKey } = {}) {
    this.pendingAudit.push({ record: { ts: new Date(this.now()).toISOString(), host: this.host, ...record }, dedupeKey });
  }

  setStatus(patch) {
    Object.assign(this.status, patch);
    try {
      this.onStatus(this.getStatus());
    } catch {
      // status listeners must never break a pass
    }
  }

  getStatus() {
    return {
      ...this.status,
      host: this.host,
      project: this.project ? { dir: this.project.dir, project: this.project.project, flowFile: this.project.flowFile, srcDir: this.project.config.destinationFolder } : null,
      onDrift: this.settings.onDrift,
      queue: { running: Boolean(this.queue.running), pending: Boolean(this.queue.pending) },
      lockHeld: Boolean(this.lock?.held)
    };
  }

  /**
   * FS-SPL-1 / FS-SPL-4: called from the flows:started handler. Only queues.
   * @param {{ flows: any[], rev?: string, type?: string, diffIds?: string[] | null, full?: boolean, boot?: boolean, user?: string | null, reason?: string, migration?: boolean }} request
   */
  enqueue(request) {
    const req = { ...request, diffIds: request.diffIds ? new Set(request.diffIds) : null, users: request.user ? [request.user] : [], types: [request.type || 'full'], at: this.now() };
    req.full = Boolean(request.full || !request.diffIds);
    const pending = this.queue.pending;
    if (pending) {
      pending.flows = req.flows;
      pending.rev = req.rev;
      pending.at = req.at;
      pending.flowsStamp = req.flowsStamp;
      pending.full = pending.full || req.full;
      pending.boot = pending.boot || req.boot;
      pending.migration = pending.migration || req.migration;
      if (pending.diffIds && req.diffIds) for (const id of req.diffIds) pending.diffIds.add(id);
      else pending.diffIds = null;
      pending.users.push(...req.users);
      pending.types.push(...req.types);
      pending.revs.push(req.rev);
      if (req.reason) pending.reason = req.reason;
    } else {
      req.revs = [req.rev];
      this.queue.pending = req;
    }
    this.kick();
    return this.waitIdle();
  }

  /** Queue an audit-only job (records outside a split pass, such as reload). */
  enqueueAudit(record) {
    this.queueAudit(record);
    return this.enqueueJob(() => this.flushAuditOnly());
  }

  /** Runs fn inside the queue, between passes; resolves with its result. */
  enqueueJob(fn) {
    return new Promise((resolve, reject) => {
      this.queue.jobs.push({ fn, resolve, reject });
      this.kick();
    });
  }

  kick() {
    if (this.queue.running || this.closed || this.queue.retryTimer || this.switching) return;
    // Jobs (verify, audit) run between passes, but never twice in a row
    // while a deploy waits.
    const preferPass = this.queue.pending && this.lastRunWasJob;
    const job = preferPass ? null : this.queue.jobs.shift() || null;
    const req = job ? null : this.queue.pending;
    this.lastRunWasJob = Boolean(job);
    if (!job && !req) return;
    if (req) this.queue.pending = null;
    this.queue.running = (async () => {
      await this.ready;
      if (job) {
        try {
          const result = await job.fn();
          if (result && result.retry) return { job, outcome: { retry: true } };
          job.resolve(result);
        } catch (error) {
          job.reject(error);
        }
        return { job, outcome: null };
      }
      let outcome;
      try {
        outcome = await this.pass(req);
      } catch (error) {
        outcome = { retry: this.settings.retryOnError !== false && error.code !== 'LOCK_WAIT_EXCEEDED', error };
        this.cache.needFull = true;
        this.setStatus({ state: 'error', lastError: safeError(error) });
        this.log.error(`Split pass failed: ${error.message}`, { key: error.code || 'PASS_FAILED' });
        this.queueAudit({ event: 'write-error', error: safeError(error), deployTypes: req.types, flowsRev: req.rev || null });
      }
      return { req, outcome };
    })().then(({ req: done, job: doneJob, outcome }) => {
      this.queue.running = null;
      if (outcome?.retry && !this.closed) {
        // FS-POD-3 / goal 2: nothing is dropped; retry later merged with newer requests.
        if (doneJob) this.queue.jobs.unshift(doneJob);
        else this.requeue(done);
        const delay = this.queue.retryDelay;
        this.queue.retryDelay = Math.min(delay * 2, 10_000);
        this.queue.retryTimer = setTimeout(() => {
          this.queue.retryTimer = null;
          this.kick();
        }, Math.round(delay / 2 + Math.random() * delay / 2));
      } else {
        this.queue.retryDelay = 1000;
        this.kick();
      }
      this.resolveIdle();
    });
  }

  requeue(req) {
    const pending = this.queue.pending;
    if (!pending) {
      this.queue.pending = req;
      return;
    }
    // Newer request carries the newer flows; widen it with the older one's scope.
    pending.full = pending.full || req.full || this.cache.needFull;
    pending.boot = pending.boot || req.boot;
    pending.migration = pending.migration || req.migration;
    if (pending.diffIds && req.diffIds) for (const id of req.diffIds) pending.diffIds.add(id);
    else pending.diffIds = null;
    pending.users.unshift(...req.users);
    pending.types.unshift(...req.types);
    pending.revs.unshift(...req.revs);
  }

  /** Resolves with the status when idle, or false after timeoutMs. */
  waitIdle(timeoutMs) {
    if (!this.idleWaiters) this.idleWaiters = [];
    return new Promise((resolve) => {
      let timer = null;
      const waiter = (status) => {
        if (timer) clearTimeout(timer);
        resolve(status);
      };
      this.idleWaiters.push(waiter);
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.idleWaiters = this.idleWaiters.filter((w) => w !== waiter);
          resolve(false);
        }, timeoutMs);
        timer.unref?.();
      }
      this.resolveIdle();
    });
  }

  resolveIdle() {
    if (this.queue.running || this.queue.pending || this.queue.jobs.length) return;
    const waiters = this.idleWaiters || [];
    this.idleWaiters = [];
    for (const resolve of waiters) resolve(this.getStatus());
  }

  /**
   * Builds the plan of file operations for a request without touching disk.
   */
  async plan(req) {
    const sliceMs = this.settings.sliceMs;
    let sliceStart = performance.now();
    const maybeYield = async () => {
      if (performance.now() - sliceStart > sliceMs) {
        await yieldLoop();
        sliceStart = performance.now();
      }
    };
    const cache = this.cache;
    const index = await indexFlowsAsync(req.flows, maybeYield);
    const bases = unitBases(index.units);
    const positions = new Map();
    if (this.project.config.ignorePositionChanges) {
      for (const node of req.flows) {
        if (!node || !hasCanvasPosition(node)) continue;
        const unit = index.units.get(index.nodeUnit.get(node.id));
        if (!unit || unit.kind === 'config') continue;
        const old = cache.positions.get(node.id);
        positions.set(node.id, old?.type === node.type ? old : { type: node.type, x: node.x, y: node.y });
      }
    }
    const full = req.full || cache.needFull || req.boot || req.migration;
    const preserveDrift = req.boot && this.settings.onDrift === 'report';

    // Candidate units (FS-SPL-2, FS-SPL-3).
    const candidates = new Set();
    const fps = new Map();
    if (full) {
      for (const key of index.units.keys()) candidates.add(key);
    } else {
      for (const id of req.diffIds) {
        const now = index.nodeUnit.get(id);
        const before = cache.nodeUnit.get(id);
        if (now) candidates.add(now);
        if (before) candidates.add(before);
      }
      for (const [key, unit] of index.units) {
        const previous = cache.units.get(key);
        if (!previous || previous.base !== bases.get(key)) { candidates.add(key); continue; }
        if (candidates.has(key)) continue;
        // Positions and wires are invisible to the deploy diff.
        const fp = layoutFingerprint(unit);
        fps.set(key, fp);
        if (fp !== previous.fp) candidates.add(key);
        await maybeYield();
      }
      for (const key of cache.units.keys()) if (!index.units.has(key)) candidates.add(key);
      // FS-DRIFT-2: report-policy drift is restored by the next deploy.
      for (const rel of cache.drift.keys()) {
        const owner = cache.pathUnit.get(rel);
        if (owner) candidates.add(owner);
      }
    }

    const virtual = new Map(cache.disk);
    const expected = full ? new Map() : new Map(cache.expected);
    const ops = { renameDirs: [], writes: new Map(), deletes: new Set(), touchedDirs: new Set() };
    const newUnits = full ? new Map() : new Map(cache.units);
    const extract = this.project.config.extractCode;

    // Tab/subflow renames keep their directory: one directory rename (FS-SPL-5).
    // Also on full deploys, as long as the previous state is known.
    if (!req.boot && !req.migration && !cache.needFull && cache.units.size) {
      for (const key of candidates) {
        const previous = cache.units.get(key);
        const unit = index.units.get(key);
        if (!previous || !unit || previous.base === bases.get(key)) continue;
        const oldDir = unitPaths(unit, previous.base).dir;
        const newDir = unitPaths(unit, bases.get(key)).dir;
        const moving = [...virtual.keys()].filter((rel) => rel.startsWith(`${oldDir}/`));
        if (!moving.length || virtual.has(newDir) || [...virtual.keys()].some((rel) => rel.startsWith(`${newDir}/`))) continue;
        ops.renameDirs.push({ from: oldDir, to: newDir });
        for (const rel of moving) {
          const target = `${newDir}/${rel.slice(oldDir.length + 1)}`;
          virtual.set(target, virtual.get(rel));
          virtual.delete(rel);
        }
      }
    }

    const generated = new Map(); // rel -> sha
    const contents = new Map();
    const changedUnits = new Set();
    // Forget the old files of every candidate first, so a new unit that takes
    // over a path of a removed one keeps it (no order dependency).
    for (const key of candidates) {
      const previous = cache.units.get(key);
      if (previous) for (const rel of previous.files) expected.delete(rel);
    }
    for (const key of candidates) {
      const unit = index.units.get(key);
      const previous = cache.units.get(key);
      if (!unit) {
        newUnits.delete(key);
        if (previous) {
          for (const rel of previous.files) if (virtual.has(rel)) ops.deletes.add(rel);
          changedUnits.add(key);
        }
        continue;
      }
      const base = bases.get(key);
      const files = renderUnit(unit, base, { extractCode: extract, positions });
      const fileSet = new Set();
      for (const [rel, content] of files) {
        const sha = sha256(content);
        generated.set(rel, sha);
        expected.set(rel, sha);
        fileSet.add(rel);
        if (virtual.get(rel) !== sha) {
          contents.set(rel, content);
        }
      }
      if (!full && previous) {
        for (const rel of previous.files) {
          const moved = ops.renameDirs.find((r) => rel.startsWith(`${r.from}/`));
          const now = moved ? `${moved.to}/${rel.slice(moved.from.length + 1)}` : rel;
          if (!fileSet.has(now) && virtual.has(now)) ops.deletes.add(now);
        }
      }
      newUnits.set(key, { kind: unit.kind, base, files: fileSet, fp: fps.get(key) || layoutFingerprint(unit) });
      await maybeYield();
    }

    // tabs-order.json (FS-FMT-3) is cheap and always checked.
    const orderContent = renderTabsOrder(index.tabOrder);
    const orderSha = sha256(orderContent);
    expected.set(TABS_ORDER_FILE, orderSha);
    generated.set(TABS_ORDER_FILE, orderSha);
    if (virtual.get(TABS_ORDER_FILE) !== orderSha) contents.set(TABS_ORDER_FILE, orderContent);

    if (full) {
      for (const rel of virtual.keys()) if (!generated.has(rel)) ops.deletes.add(rel);
    } else {
      for (const [rel, kind] of cache.drift) {
        if (kind !== 'unknown') continue;
        const moved = ops.renameDirs.find((r) => rel.startsWith(`${r.from}/`));
        const now = moved ? `${moved.to}/${rel.slice(moved.from.length + 1)}` : rel;
        if (!generated.has(now) && virtual.has(now)) ops.deletes.add(now);
      }
    }
    // A path that is generated in this pass is never deleted.
    for (const rel of [...ops.deletes]) if (generated.has(rel)) ops.deletes.delete(rel);

    // Drift handling (FS-DRIFT-2): at startup with policy "report" a drifted
    // file is left as it is until the next deploy.
    const drift = new Map();
    const manifestFiles = cache.manifest?.files || null;
    if (preserveDrift && manifestFiles) {
      for (const rel of [...contents.keys()]) {
        if (manifestFiles[rel] === generated.get(rel) && cache.drift.has(rel)) {
          contents.delete(rel);
          drift.set(rel, cache.drift.get(rel));
        }
      }
      for (const rel of [...ops.deletes]) {
        if (cache.drift.has(rel)) {
          ops.deletes.delete(rel);
          drift.set(rel, cache.drift.get(rel));
        }
      }
    }

    for (const [rel] of contents) ops.writes.set(rel, contents.get(rel));
    const pathUnit = new Map();
    const dirUnit = new Map();
    for (const [key, unit] of newUnits) {
      for (const rel of unit.files) {
        pathUnit.set(rel, key);
        if (rel.endsWith('.json') && rel.indexOf('/') === rel.lastIndexOf('/')) dirUnit.set(rel.slice(0, -5), key);
      }
    }
    const unitFor = (rel) => pathUnit.get(rel) || cache.pathUnit.get(rel) || dirUnit.get(dirOf(rel)) || null;
    for (const rel of ops.writes.keys()) changedUnits.add(unitFor(rel));
    for (const rel of ops.deletes) {
      ops.touchedDirs.add(dirOf(rel));
      changedUnits.add(unitFor(rel));
    }
    for (const r of ops.renameDirs) changedUnits.add(dirUnit.get(r.to));

    const sameExpected = sameMap(expected, cache.expected);
    const manifestChanged = !sameExpected || !cache.manifest;
    const flowAttributes = this.project.flowFile ? gitattributesUpdate(cache.gitattributes, this.project.flowFile) : null;
    const attributesBase = flowAttributes === null ? cache.gitattributes : flowAttributes;
    const metadataAttributes = metadataAttributesUpdate(attributesBase, this.project.config.destinationFolder, this.project.config.collapseMetadataDiff);
    const gitattributes = metadataAttributes === null ? flowAttributes : metadataAttributes;
    const nothing = !ops.writes.size && !ops.deletes.size && !ops.renameDirs.length && !manifestChanged && gitattributes === null;
    return {
      invalid: index.invalid,
      index, ops, expected: sameExpected ? cache.expected : expected, newUnits, pathUnit, positions, drift, nothing, gitattributes, previousUnits: cache.units,
      changedUnits: [...changedUnits].filter(Boolean),
      tmpFiles: cache.tmpFiles.slice()
    };
  }

  async pass(req) {
    if (!this.project) throw new Error('project is not set');
    const started = performance.now();
    this.fsx.resetCounters();
    this.pfs.resetCounters();
    let plan = await this.plan(req);
    this.reportInvalid(req, plan.invalid);
    const migration = req.migration && this.project.legacyConfig ? true : false;
    if (plan.nothing && !migration && !this.pendingAudit.length) {
      this.commitCache(req, plan, plan.ops);
      this.finishPass(req, plan, { written: [], deleted: [], renamed: [] }, started, false);
      return { changed: false };
    }

    // Writes needed: acquire the lock (FS-POD-1, FS-POD-3).
    if (!(await this.lock.acquire())) {
      const owner = this.lock.lastOwner;
      req.lockWaitSince = req.lockWaitSince || this.now();
      if (this.settings.lockWaitMs && this.now() - req.lockWaitSince > this.settings.lockWaitMs) {
        throw Object.assign(new Error(`src/ stayed locked by ${owner?.host || 'another pod'}`), { code: 'LOCK_WAIT_EXCEEDED' });
      }
      this.setStatus({ state: 'waiting-lock', lockOwner: owner });
      this.log.info(`src/ is locked by ${owner?.host || 'another pod'}; retrying`, { key: 'LOCK_BUSY' });
      return { retry: true };
    }
    this.setStatus({ state: 'writing', lockOwner: { host: this.host } });
    let result;
    try {
      // Another pod may have written since our scan (or left a half pass
      // behind when it lost the lock): refresh before writing.
      const manifestNow = await this.fsx.readText(MANIFEST_FILE);
      // flows.json (shared by all pods) is the authority: if it was saved
      // again after the flows of this request were read, a newer deploy
      // exists and its own pass writes it. Never overwrite with older flows.
      if (await this.flowsFileChanged(req)) {
        if (manifestNow !== this.cache.manifestRaw) await this.loadFromDisk({ origin: 'conflict', audit: false });
        this.log.warn(`skipped writing flows rev ${req.rev || '?'}: ${this.project.flowFile} was saved again since`, { key: 'STALE_PASS' });
        this.queueAudit({ event: 'stale-pass-skipped', flowsRev: req.rev || null });
        await this.flushAudit();
        this.finishPass(req, plan, { written: [], deleted: [], renamed: [] }, started, false, 'skipped');
        return { changed: false };
      }
      if (manifestNow !== this.cache.manifestRaw || this.lock.requiresRescan) {
        this.log.info('src/ changed on disk since the last scan; rescanning before writing', { key: 'RESCAN' });
        await this.loadFromDisk({ origin: 'rescan' });
        this.lock.requiresRescan = false;
        this.setStatus({ state: 'writing', lockOwner: { host: this.host } });
        plan = await this.plan({ ...req, full: true });
      }
      let renamed = [];
      if (migration) renamed = await this.runLegacyMigration(req);
      if (renamed.length) {
        await this.loadFromDisk({ origin: 'migration' });
        this.setStatus({ state: 'writing', lockOwner: { host: this.host } });
        plan = await this.plan({ ...req, full: true });
      }
      if (plan.nothing && !this.pendingAudit.length && !migration) {
        this.commitCache(req, plan, plan.ops);
        this.finishPass(req, plan, { written: [], deleted: [], renamed: [] }, started, false);
        return { changed: false };
      }
      result = await this.execute(req, plan);
      result.renamed.push(...renamed);
    } finally {
      this.fsx.beforeCommit = null;
      this.pfs.beforeCommit = null;
      await this.lock.release().catch(() => {});
    }
    this.finishPass(req, plan, result, started, true);
    return { changed: true, result };
  }

  async flowsFileChanged(req) {
    if (!req.flowsStamp || !this.project?.flowFile) return false;
    let stat = null;
    try {
      stat = await this.pfs.stat(this.project.flowFile);
    } catch {
      return false;
    }
    if (!stat) return false;
    return stat.mtimeMs !== req.flowsStamp.mtimeMs || stat.size !== req.flowsStamp.size;
  }

  /** Nodes Node-RED would run but the split can't hold: never silent. */
  reportInvalid(req, invalid) {
    if (!invalid || !invalid.length) {
      this.status.invalidNodes = 0;
      return;
    }
    this.status.invalidNodes = invalid.length;
    const key = `${req.rev}:${invalid.length}`;
    if (this.invalidReported === key) return;
    this.invalidReported = key;
    this.log.error(`${invalid.length} node(s) without a unique string ID can't be written to src/; verify will fail`, { key: 'INVALID_NODES' });
    this.queueAudit({ event: 'invalid-nodes', flowsRev: req.rev || null, nodes: invalid.slice(0, 50) });
  }

  async fenced() {
    if (!(await this.lock.fence())) {
      throw Object.assign(new Error('Lost the src/ lock to another pod; writes stopped'), { code: 'LOCK_LOST' });
    }
  }

  async execute(req, plan) {
    const { ops } = plan;
    const fsx = this.fsx;
    const before = this.cache.manifest?.stateSha256 || null;
    const written = [];
    const deleted = [];
    const renamed = [];
    const batchSize = Math.max(1, this.settings.concurrency);
    // FS-POD-4: every change becomes visible only while our fence is fresh.
    const commitHook = async () => {
      if (!(await this.lock.fenceIfOld())) throw Object.assign(new Error('Lost the src/ lock to another pod; writes stopped'), { code: 'LOCK_LOST' });
    };
    fsx.beforeCommit = commitHook;
    this.pfs.beforeCommit = commitHook;

    await this.fenced();
    for (const r of ops.renameDirs) {
      await fsx.rename(r.from, r.to);
      renamed.push(`${r.from} -> ${r.to}`);
      for (const [rel, sha] of [...this.cache.disk]) {
        if (rel.startsWith(`${r.from}/`)) {
          this.cache.disk.delete(rel);
          this.cache.disk.set(`${r.to}/${rel.slice(r.from.length + 1)}`, sha);
        }
      }
      ops.touchedDirs.add(dirOf(r.from));
    }

    const writes = sortStrings(ops.writes.keys());
    for (let i = 0; i < writes.length; i += batchSize) {
      if (i > 0 || ops.renameDirs.length) await this.fenced();
      const batch = writes.slice(i, i + batchSize);
      await settleAll(batch.map(async (rel) => {
        const content = ops.writes.get(rel);
        await fsx.writeAtomic(rel, content);
        this.cache.disk.set(rel, sha256(content));
        written.push(rel);
      }));
    }
    const deletes = sortStrings(ops.deletes);
    for (let i = 0; i < deletes.length; i += batchSize) {
      await this.fenced();
      const batch = deletes.slice(i, i + batchSize);
      await settleAll(batch.map(async (rel) => {
        await fsx.unlink(rel);
        this.cache.disk.delete(rel);
        deleted.push(rel);
      }));
    }
    // Empty directories left by deletes and renames.
    const dirs = sortStrings(ops.touchedDirs).sort((a, b) => b.length - a.length);
    for (const dir of dirs) {
      if (!dir || Object.values(UNIT_DIRS).includes(dir)) continue;
      if ([...this.cache.disk.keys()].some((rel) => rel.startsWith(`${dir}/`))) continue;
      await fsx.rmdirIfEmpty(dir);
    }
    for (const tmp of plan.tmpFiles) await fsx.unlink(tmp);
    this.cache.tmpFiles = [];

    // The lock is runtime state, never part of a commit.
    if (this.cache.metaIgnore !== META_IGNORE_CONTENT) {
      await this.fsx.writeAtomic(META_IGNORE, META_IGNORE_CONTENT);
      this.cache.metaIgnore = META_IGNORE_CONTENT;
    }
    if (plan.gitattributes !== null) {
      await this.pfs.writeAtomic('.gitattributes', plan.gitattributes);
      this.cache.gitattributes = plan.gitattributes;
    }

    // FS-FMT-10: manifest only when files changed.
    const fileChange = written.length || deleted.length || renamed.length || !sameMap(plan.expected, this.cache.expected) || !this.cache.manifest;
    let manifestRaw = this.cache.manifestRaw;
    if (fileChange) {
      await this.fenced();
      await yieldLoop();
      manifestRaw = renderManifest({
        hashes: plan.expected,
        stateSha256: this.stateSha(plan.expected),
        flowsRev: req.rev,
        flowsAt: req.at ? new Date(req.at).toISOString() : null,
        host: this.host,
        writtenAt: new Date(this.now()).toISOString(),
        generator: this.generator
      });
      await fsx.writeAtomic(MANIFEST_FILE, manifestRaw);
    }
    await yieldLoop();
    const after = this.stateSha(plan.expected);
    this.commitCache(req, plan, ops, manifestRaw);

    // FS-AUD-1: one record per pass that changed files.
    const records = [];
    if (fileChange) {
      records.push({
        event: req.migration ? 'migration' : req.reload ? 'reload' : req.boot ? 'startup-sync' : 'deploy',
        passId: req.passId || randomBytes(6).toString('hex'),
        user: req.users.length ? req.users[req.users.length - 1] : null,
        users: [...new Set(req.users)],
        deployType: req.types[req.types.length - 1] || null,
        deployTypes: req.types,
        flowsRev: req.rev || null,
        units: plan.changedUnits.map((key) => describeUnit(key, plan.index, plan.previousUnits)).filter(Boolean),
        written: sortStrings(written),
        deleted: sortStrings(deleted),
        renamed,
        sha256Before: before,
        sha256After: after
      });
    }
    await this.flushAudit(records);
    // A pause after the last fence could have let another pod in: if so, our
    // cache no longer describes src/; rescan on the next pass.
    if (!(await this.lock.fence())) {
      this.cache.needFull = true;
      this.cache.manifestRaw = null;
    }
    return { written, deleted, renamed, before, after, records };
  }

  async flushAudit(records = []) {
    // Records leave the queue only once they are on disk (FS-AUD-1, FS-AUD-2).
    for (const record of records) this.queueAudit(record);
    if (!this.pendingAudit.length) return [];
    await this.fenced();
    this.audit.invalidate();
    const written = [];
    while (this.pendingAudit.length) {
      const item = this.pendingAudit[0];
      if (!(item.dedupeKey && (await this.auditHasKey(item.dedupeKey)))) {
        await this.audit.append(item.record);
        written.push(item.record);
      }
      this.pendingAudit.shift();
    }
    return written;
  }

  async auditHasKey(key) {
    const text = await this.fsx.readText('.redkern-splitter/audit.jsonl');
    return text !== null && text.slice(-256 * 1024).includes(`"driftKey":"${key}"`);
  }

  async flushAuditOnly() {
    if (!this.pendingAudit.length) return { changed: false };
    if (!(await this.lock.acquire())) {
      this.setStatus({ state: 'waiting-lock', lockOwner: this.lock.lastOwner });
      return { retry: true };
    }
    try {
      await this.flushAudit();
    } finally {
      await this.lock.release().catch(() => {});
    }
    return { changed: true };
  }

  commitCache(req, plan, ops, manifestRaw) {
    const cache = this.cache;
    cache.expected = plan.expected;
    cache.units = plan.newUnits;
    cache.pathUnit = plan.pathUnit;
    cache.nodeUnit = plan.index.nodeUnit;
    cache.positions = plan.positions;
    cache.needFull = false;
    if (manifestRaw !== undefined && manifestRaw !== cache.manifestRaw) {
      cache.manifestRaw = manifestRaw;
      cache.manifest = parseManifest(manifestRaw);
    }
    // Remaining drift = preserved paths only.
    cache.drift = new Map(plan.drift);
    this.status.drift = [...cache.drift].map(([rel, kind]) => ({ path: rel, kind }));
  }

  finishPass(req, plan, result, started, wrote, typeOverride) {
    const ms = Math.round(performance.now() - started);
    const summary = {
      at: new Date(this.now()).toISOString(),
      type: typeOverride || (req.migration ? 'migration' : req.reload ? 'reload' : req.boot ? 'startup' : req.types[req.types.length - 1] || 'full'),
      rev: req.rev || null,
      written: result.written.length,
      deleted: result.deleted.length,
      renamed: result.renamed.length,
      ms,
      ops: { src: { ...this.fsx.counters }, project: { ...this.pfs.counters } },
      user: req.users[req.users.length - 1] || null
    };
    // The state this pod's flows render to: the authority test for overwrite.
    if (!typeOverride) this.lastPassState = this.stateSha(this.cache.expected);
    this.setStatus({
      state: this.cache.drift.size ? 'drift' : 'complete',
      stateSha256: this.cache.manifest?.stateSha256 || this.stateSha(this.cache.expected),
      lastPass: summary,
      lastError: null,
      lockOwner: null
    });
    this.log.debug(`pass ${summary.type}: ${summary.written} written, ${summary.deleted} deleted, ${summary.renamed} renamed in ${ms} ms`);
  }

  stateSha(map) {
    if (this.lastState && this.lastState.map === map) return this.lastState.sha;
    const sha = stateHash(map);
    this.lastState = { map, sha };
    return sha;
  }

  async runLegacyMigration(req) {
    const legacy = this.project.legacyConfig;
    const plan = await planLegacyMigration({ fsx: this.fsx, flows: req.flows, legacyConfig: legacy, extractCode: this.project.config.extractCode });
    const renamed = [];
    for (const step of plan.renames) {
      await this.fenced();
      try {
        await this.fsx.rename(step.from, step.to);
        renamed.push(`${step.from} -> ${step.to}`);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    for (const rel of plan.deletes) await this.fsx.unlink(rel);
    for (const dir of plan.rmdirs) await this.fsx.rmdirIfEmpty(dir);
    if (this.project.configToWrite) {
      await this.pfs.writeAtomic(require('./constants.js').CONFIG_FILE, this.project.configToWrite);
      this.project.configToWrite = null;
    }
    this.project.legacyConfig = null;
    this.queueAudit({ event: 'migration-renames', from: '@yroshcha/node-red-contrib-flow-splitter-extended', renamed: renamed.length, deleted: plan.deletes.length });
    return renamed;
  }

  /**
   * On-demand drift check (GET /verify, FS-DRIFT-3). Runs inside the queue so
   * it never overlaps a pass; drift is measured against the manifest on disk,
   * which may have been written by another pod.
   */
  rescan({ keepContent = false } = {}) {
    return this.enqueueJob(async () => {
      const before = this.cache.manifestRaw;
      const previous = this.status.state;
      const lastPassState = this.lastPassState;
      // After a failed pass our own half-written files differ from the
      // manifest until the retry: that is not drift.
      const retrying = Boolean(this.queue.pending || this.queue.retryTimer || previous === 'error' || previous === 'waiting-lock');
      const scan = await this.loadFromDisk({ origin: 'verify', keepContent, audit: !retrying });
      const drift = [...this.cache.drift].map(([rel, kind]) => ({ path: rel, kind }));
      // Our cache stays valid when nobody else wrote the manifest.
      if (this.cache.manifestRaw === before && this.cache.loaded && !retrying) this.cache.needFull = false;
      if (drift.length && !retrying) {
        const manifest = this.cache.manifest;
        const authority = this.lastRequest && manifest && lastPassState && manifest.stateSha256 === lastPassState;
        if (this.settings.onDrift === 'overwrite' && authority) {
          // We run the flows the manifest describes: restore src/ from them.
          this.enqueue({ ...this.lastRequest, full: true, boot: false, reason: 'drift-overwrite' });
        } else if (this.pendingAudit.length) {
          this.queue.jobs.push({ fn: () => this.flushAuditOnly(), resolve: () => {}, reject: () => {} });
        }
      }
      // verify never claims "complete" for work that is still pending.
      let state = previous;
      if (drift.length && !retrying) state = 'drift';
      else if (previous === 'drift' && !drift.length) state = 'complete';
      this.setStatus({ state, drift: retrying ? this.status.drift : drift });
      return { drift: retrying ? [] : drift, pendingWork: retrying, files: this.cache.disk.size, scan };
    });
  }

  async close() {
    this.closed = true;
    for (const job of this.queue.jobs.splice(0)) job.reject(Object.assign(new Error('splitter closed'), { code: 'CLOSED' }));
    if (this.queue.retryTimer) clearTimeout(this.queue.retryTimer);
    this.queue.retryTimer = null;
    if (this.queue.running) await this.queue.running.catch(() => {});
    if (this.lock) await this.lock.release().catch(() => {});
  }
}

function describeUnit(key, index, previous) {
  const unit = index.units.get(key);
  if (!unit) return { kind: previous?.get(key)?.kind || null, id: key, removed: true };
  return { kind: unit.kind, id: unit.id, label: unit.kind === 'tab' ? unit.head.label || null : unit.head.name || null };
}

async function settleAll(promises) {
  // Never leave writes in flight when one fails: the lock is released after.
  const results = await Promise.allSettled(promises);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

function sameMap(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}

function safeError(error) {
  // FS-SEC-3: no stack, no absolute paths outside.
  const message = String(error?.message || error).replace(/(^|[\s'"(])(\/[^\s'"]+)/g, (_, lead, abs) => `${lead}${path.basename(abs)}`);
  return { code: error?.code || 'ERROR', message };
}

module.exports = { Splitter, safeError };
