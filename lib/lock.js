'use strict';

const { randomBytes } = require('node:crypto');
const { LOCK_FILE, META_DIR, TMP_PREFIX } = require('./constants.js');

const MUTEX_FILE = `${META_DIR}/lock.takeover`;
const MUTEX_STALE_MS = 15_000;

/**
 * FS-POD-1..4: single writer per src/ on a shared volume.
 *
 * - The lock is created atomically with its content: written to a temp file
 *   and hard-linked to `lock` (link fails when `lock` exists, like O_EXCL),
 *   so nobody ever reads a half-written lock (FS-POD-1).
 * - The owner refreshes it by touching its mtime every refreshMs. The content
 *   is never rewritten, so a paused owner can't overwrite a new owner's lock.
 * - A stale lock (FS-POD-2) fails closed. An operator must confirm that its
 *   owner is stopped before removing it; the next owner rescans src/.
 * - Releasing a lock is serialized under a second O_EXCL file,
 *   `lock.takeover`, and removes it only when its token still matches.
 * - The writer fences (re-reads the token) before batches of writes and before
 *   a change becomes visible when its last check is older than a third of
 *   staleMs (FS-POD-4).
 */
class SplitLock {
  /**
   * @param {import('./fsops.js').FsOps} fsx
   * @param {{ host: string, staleMs: number, refreshMs: number, podIdentity?: object, canRecoverStale?: (owner: object) => Promise<boolean>, recoveryCheckIntervalMs?: number, now?: () => number, onEvent?: (event: object) => void }} options
   */
  constructor(fsx, { host, staleMs, refreshMs, podIdentity = {}, canRecoverStale = async () => false, recoveryCheckIntervalMs = 10_000, now = Date.now, onEvent = () => {} }) {
    this.fsx = fsx;
    this.host = host;
    this.staleMs = staleMs;
    this.refreshMs = refreshMs;
    this.podIdentity = podIdentity;
    this.canRecoverStale = canRecoverStale;
    this.recoveryCheckIntervalMs = recoveryCheckIntervalMs;
    this.now = now;
    this.onEvent = onEvent;
    this.token = null;
    this.acquiredAt = null;
    this.timer = null;
    this.lastOwner = null;
    this.lastFenceAt = 0;
    this.staleObserved = false;
    this.staleLockKey = null;
    this.lastRecoveryCheckAt = Number.NEGATIVE_INFINITY;
    this.requiresRescan = false;
  }

  get held() {
    return this.token !== null;
  }

  content(token, acquiredAt) {
    return `${JSON.stringify({ host: this.host, pid: process.pid, token, acquiredAt: new Date(acquiredAt).toISOString(), ...this.podIdentity })}\n`;
  }

  async read() {
    const text = await this.fsx.readText(LOCK_FILE);
    if (text === null) return null;
    let value = {};
    let invalid = false;
    try {
      value = JSON.parse(text);
    } catch {
      invalid = true;
    }
    return { ...value, raw: text, invalid };
  }

  /** Age of a file by its mtime (refreshes touch the lock). */
  async age(rel = LOCK_FILE) {
    const stat = await this.fsx.stat(rel);
    return stat ? this.now() - stat.mtimeMs : null;
  }

  /** Writes a complete temp file next to the lock and returns its path. */
  async prepare(token, acquiredAt) {
    const tmp = `${META_DIR}/${TMP_PREFIX}lock-${randomBytes(6).toString('hex')}`;
    await this.fsx.createExclusive(tmp, this.content(token, acquiredAt));
    await this.fsx.touch(tmp, this.now());
    return tmp;
  }

  held_(token, acquiredAt) {
    this.token = token;
    this.acquiredAt = acquiredAt;
    this.lastOwner = { host: this.host };
    this.lastFenceAt = Date.now();
    this.startRefresh();
    return true;
  }

  acquired_(token, acquiredAt) {
    if (this.staleObserved) this.requiresRescan = true;
    this.staleObserved = false;
    this.staleLockKey = null;
    return this.held_(token, acquiredAt);
  }

  /** Runs fn while holding the takeover mutex; resolves undefined when busy. */
  async withMutex(fn) {
    const mine = `${this.host}:${randomBytes(6).toString('hex')}\n`;
    if (!(await this.fsx.createExclusive(MUTEX_FILE, mine))) {
      const age = await this.age(MUTEX_FILE);
      // A pod that died inside the few milliseconds of a takeover.
      if (age !== null && age > MUTEX_STALE_MS) await this.fsx.unlink(MUTEX_FILE);
      return undefined;
    }
    await this.fsx.touch(MUTEX_FILE, this.now());
    try {
      return await fn();
    } finally {
      if ((await this.fsx.readText(MUTEX_FILE)) === mine) await this.fsx.unlink(MUTEX_FILE);
    }
  }

  /** @returns {Promise<boolean>} */
  async acquire() {
    if (this.held) return true;
    const token = randomBytes(12).toString('hex');
    const acquiredAt = this.now();
    const tmp = await this.prepare(token, acquiredAt);
    try {
      if (await this.fsx.link(tmp, LOCK_FILE)) return this.acquired_(token, acquiredAt);
      let current = await this.read();
      if (current === null) {
        // Released between our two calls: one more atomic create, never a replace.
        if (await this.fsx.link(tmp, LOCK_FILE)) return this.acquired_(token, acquiredAt);
        current = await this.read();
        if (current === null) return false;
      }
      const age = await this.age();
      this.lastOwner = { host: current.host || 'unknown', ageMs: age, stale: current.invalid || age === null || age > this.staleMs };
      if (!current.invalid && age !== null && age <= this.staleMs) return false;
      this.staleObserved = true;
      const staleKey = current.token || current.raw;
      if (staleKey !== this.staleLockKey) {
        this.staleLockKey = staleKey;
        this.lastRecoveryCheckAt = Number.NEGATIVE_INFINITY;
        this.onEvent({ event: 'stale-lock-blocked', previousHost: current.host || null, previousAgeMs: age });
      }
      if (this.now() - this.lastRecoveryCheckAt >= this.recoveryCheckIntervalMs) {
        this.lastRecoveryCheckAt = this.now();
        let ownerStopped = false;
        try { ownerStopped = await this.canRecoverStale(current); } catch { ownerStopped = false; }
        if (ownerStopped) {
          const removed = await this.withMutex(async () => {
            const again = await this.read();
            const againAge = await this.age();
            if (!again || again.raw !== current.raw || (!again.invalid && againAge !== null && againAge <= this.staleMs)) return false;
            return this.fsx.unlink(LOCK_FILE);
          });
          if (removed && await this.fsx.link(tmp, LOCK_FILE)) {
            this.onEvent({ event: 'stale-lock-recovered', previousHost: current.host || null, previousPod: current.podName || null, previousAgeMs: age });
            return this.acquired_(token, acquiredAt);
          }
        }
      }
      return false;
    } finally {
      await this.fsx.unlink(tmp);
    }
  }

  /** FS-POD-4: verifies that this process still owns the lock. */
  async fence() {
    if (!this.held) return false;
    const current = await this.read();
    if (current && !current.invalid && current.token === this.token) {
      this.lastFenceAt = Date.now();
      return true;
    }
    const owner = current?.host || null;
    this.stopRefresh();
    this.token = null;
    this.onEvent({ event: 'lock-lost', currentHost: owner });
    return false;
  }

  /** Fences again when the last fence is older than a third of the stale period. */
  async fenceIfOld() {
    if (Date.now() - this.lastFenceAt < this.staleMs / 3) return this.held;
    return this.fence();
  }

  startRefresh() {
    this.stopRefresh();
    this.timer = setInterval(() => {
      this.refresh().catch((error) => this.onEvent({ event: 'lock-refresh-failed', error: error.code || error.message }));
    }, this.refreshMs);
    this.timer.unref?.();
  }

  stopRefresh() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async refresh() {
    if (!this.held) return false;
    if (!(await this.fence())) return false;
    await this.fsx.touch(LOCK_FILE, this.now());
    return true;
  }

  /** Removes the lock only while it is ours, under the takeover mutex. */
  async release() {
    this.stopRefresh();
    if (!this.held) return false;
    const token = this.token;
    this.token = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const result = await this.withMutex(async () => {
        const current = await this.read();
        if (current && !current.invalid && current.token === token) {
          await this.fsx.unlink(LOCK_FILE);
          return true;
        }
        return false;
      });
      if (result !== undefined) return result;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    // Left behind: it goes stale after staleMs and the next writer replaces it.
    return false;
  }

  async owner() {
    const current = await this.read();
    if (!current) return null;
    const age = await this.age();
    return { host: current.host || null, acquiredAt: current.acquiredAt || null, ageMs: age, stale: current.invalid || (age !== null && age > this.staleMs) };
  }
}

module.exports = { SplitLock };
