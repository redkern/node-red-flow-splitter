'use strict';

const { AUDIT_FILE, META_DIR } = require('./constants.js');

/**
 * FS-AUD-1..3, FS-AUD-5: append-only JSONL audit log inside src/, rotated by
 * size, mirrored as a structured log line for central storage.
 */
class AuditLog {
  /**
   * @param {import('./fsops.js').FsOps} fsx
   * @param {{ maxBytes: number, keep: number, mirror?: (record: object) => void }} options
   */
  constructor(fsx, { maxBytes, keep, mirror = () => {} }) {
    this.fsx = fsx;
    this.maxBytes = maxBytes;
    this.keep = keep;
    this.mirror = mirror;
    this.size = null;
  }

  async currentSize() {
    if (this.size === null) {
      const stat = await this.fsx.stat(AUDIT_FILE);
      this.size = stat ? stat.size : 0;
    }
    return this.size;
  }

  async rotate() {
    for (let i = this.keep - 1; i >= 1; i -= 1) {
      const from = `${META_DIR}/audit.${i}.jsonl`;
      const to = `${META_DIR}/audit.${i + 1}.jsonl`;
      if (i === this.keep - 1) await this.fsx.unlink(to);
      try { await this.fsx.rename(from, to); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (this.keep >= 1) {
      try { await this.fsx.rename(AUDIT_FILE, `${META_DIR}/audit.1.jsonl`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    } else {
      await this.fsx.unlink(AUDIT_FILE);
    }
    this.size = 0;
  }

  /** Writes to src/ (caller holds the lock). */
  async append(record) {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    const size = await this.currentSize();
    if (size > 0 && size + bytes > this.maxBytes) await this.rotate();
    await this.fsx.append(AUDIT_FILE, line);
    this.size += bytes;
    this.mirror(record);
  }

  invalidate() {
    this.size = null;
  }
}

module.exports = { AuditLog };
