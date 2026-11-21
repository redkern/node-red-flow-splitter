'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { TMP_PREFIX } = require('./constants.js');
const { resolveInside } = require('./naming.js');

function parentOf(rel) {
  return rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
}

/**
 * FS-PERF-2 / FS-PERF-3 / FS-FMT-7: every file operation of the plugin goes
 * through this object. All calls are asynchronous, counted (the budgets of
 * section 6 are expressed in operations) and confined to one root directory.
 */
class FsOps {
  /**
   * @param {string} root absolute directory
   * @param {{ limiter?: { run: (fn: Function) => Promise<any> } }} [options]
   */
  constructor(root, { limiter } = {}) {
    this.root = path.resolve(root);
    this.limiter = limiter || { run: (fn) => Promise.resolve().then(() => fn({})) };
    this.knownDirs = new Set();
    this.counters = FsOps.emptyCounters();
    /** Called right before every change becomes visible (rename/unlink); may throw to stop it. */
    this.beforeCommit = null;
  }

  static emptyCounters() {
    return { read: 0, readdir: 0, stat: 0, write: 0, rename: 0, unlink: 0, mkdir: 0, rmdir: 0, append: 0 };
  }

  resetCounters() {
    const previous = this.counters;
    this.counters = FsOps.emptyCounters();
    return previous;
  }

  /** Forget every cached directory (src/ may have been changed behind our back). */
  forgetAllDirs() {
    this.knownDirs.clear();
  }

  abs(rel) {
    return rel === '' ? this.root : resolveInside(this.root, rel);
  }

  run(kind, fn) {
    return this.limiter.run(() => {
      this.counters[kind] += 1;
      return fn();
    });
  }

  async commitPoint() {
    if (this.beforeCommit) await this.beforeCommit();
  }

  /**
   * Runs a write-type operation; when its directory disappeared (git clean,
   * checkout, rm -rf src), forgets the cached directory, recreates it and
   * retries once.
   */
  async withDir(dir, fn) {
    await this.ensureDir(dir);
    try {
      return await fn();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.forgetDir(dir);
      await this.ensureDir(dir);
      return fn();
    }
  }

  async isDir(rel) {
    try {
      const stat = await this.run('stat', () => fs.lstat(this.abs(rel)));
      return stat.isDirectory();
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async stat(rel) {
    try {
      return await this.run('stat', () => fs.lstat(this.abs(rel)));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  readdir(rel) {
    return this.run('readdir', () => fs.readdir(this.abs(rel), { withFileTypes: true }));
  }

  readFile(rel) {
    return this.run('read', () => fs.readFile(this.abs(rel)));
  }

  async readText(rel) {
    try {
      return (await this.readFile(rel)).toString('utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  /** FS-PERF-3: mkdir once per directory, no existence checks per file. */
  async ensureDir(rel) {
    if (this.knownDirs.has(rel)) return;
    await this.run('mkdir', () => fs.mkdir(this.abs(rel), { recursive: true }));
    let current = rel;
    for (;;) {
      this.knownDirs.add(current);
      if (current === '') break;
      current = parentOf(current);
    }
  }

  /** FS-FMT-7: write a temp file in the same directory, then rename. */
  async writeAtomic(rel, content) {
    const dir = parentOf(rel);
    const tmpRel = `${dir ? `${dir}/` : ''}${TMP_PREFIX}${randomBytes(6).toString('hex')}`;
    const tmp = this.abs(tmpRel);
    await this.withDir(dir, () => this.run('write', () => fs.writeFile(tmp, content, { flag: 'wx' })));
    try {
      await this.commitPoint();
      await this.run('rename', () => fs.rename(tmp, this.abs(rel)));
    } catch (error) {
      await fs.unlink(tmp).catch(() => {});
      throw error;
    }
  }

  /** Exclusive create (O_EXCL). Resolves false when the file already exists. */
  async createExclusive(rel, content) {
    try {
      await this.withDir(parentOf(rel), () => this.run('write', () => fs.writeFile(this.abs(rel), content, { flag: 'wx' })));
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  }

  async append(rel, content) {
    await this.commitPoint();
    await this.withDir(parentOf(rel), () => this.run('append', () => fs.appendFile(this.abs(rel), content)));
  }

  async rename(fromRel, toRel) {
    await this.commitPoint();
    await this.withDir(parentOf(toRel), () => this.run('rename', () => fs.rename(this.abs(fromRel), this.abs(toRel))));
    this.forgetDir(fromRel);
  }

  /** Hard link (used to put a lock back atomically). Resolves false on EEXIST. */
  async link(fromRel, toRel) {
    try {
      await this.run('write', () => fs.link(this.abs(fromRel), this.abs(toRel)));
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  }

  async touch(rel, when) {
    const time = new Date(when);
    await this.run('write', () => fs.utimes(this.abs(rel), time, time));
  }

  async unlink(rel) {
    await this.commitPoint();
    try {
      await this.run('unlink', () => fs.unlink(this.abs(rel)));
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  /** Removes a directory only when it is empty. */
  async rmdirIfEmpty(rel) {
    try {
      await this.run('rmdir', () => fs.rmdir(this.abs(rel)));
      this.forgetDir(rel);
      return true;
    } catch (error) {
      if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) {
        if (error.code === 'ENOENT') this.forgetDir(rel);
        return false;
      }
      throw error;
    }
  }

  forgetDir(rel) {
    for (const dir of [...this.knownDirs]) {
      if (dir === rel || dir.startsWith(`${rel}/`) || rel === '') this.knownDirs.delete(dir);
    }
  }
}

module.exports = { FsOps };
