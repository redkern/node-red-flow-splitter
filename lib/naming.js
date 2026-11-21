'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { slugify } = require('./slug.js');

// FS-FMT-1: <slug>--<id8>. The id part depends only on the node ID, never on
// the position of the node in the flow or on other nodes, except for the
// order-independent id8 -> id12 -> full escalation inside one directory.

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function idKey(id) {
  const clean = String(id).toLowerCase().replace(/[^a-z0-9]/g, '');
  return clean.length >= 8 ? clean : `${clean}${sha256(String(id))}`.slice(0, Math.max(16, clean.length));
}

// Slugs are recomputed for every unit on every pass; memoise them.
const slugMemo = new Map();
function memoSlug(label, fallback) {
  const memoKey = `${label}\u0000${fallback}`;
  let slug = slugMemo.get(memoKey);
  if (slug === undefined) {
    slug = slugify(label, fallback);
    if (slugMemo.size > 50_000) slugMemo.clear();
    slugMemo.set(memoKey, slug);
  }
  return slug;
}

/**
 * Assigns collision-free base names for all items that live in one directory.
 * The result is independent of input order.
 * @param {Array<{ id: string, label: string, fallback: string }>} items
 * @returns {Map<string, string>} id -> base name
 */
function assignBases(items) {
  const keyed = items.map((item) => ({ id: String(item.id), key: idKey(item.id), slug: memoSlug(item.label, item.fallback) }));
  const result = new Map();
  const widths = [8, 12, Infinity];
  let pending = keyed;
  for (const width of widths) {
    const groups = new Map();
    for (const item of pending) {
      const part = width === Infinity ? item.key : item.key.slice(0, width);
      if (!groups.has(part)) groups.set(part, []);
      groups.get(part).push(item);
    }
    const next = [];
    for (const [part, group] of groups) {
      if (group.length === 1) result.set(group[0].id, `${group[0].slug}--${part}`);
      else next.push(...group);
    }
    pending = next;
    if (!pending.length) break;
  }
  // Pathological case: two IDs that differ only in characters removed by idKey.
  for (const item of pending) {
    result.set(item.id, `${item.slug}--${item.key}-${sha256(item.id).slice(0, 8)}`);
  }
  return result;
}

const SAFE_SEGMENT = /^[a-z0-9][a-z0-9-]*(?:--[a-z0-9-]+)?(?:\.[a-z0-9]+){0,2}$/;

function isSafeFileName(name) {
  return typeof name === 'string' && name.length <= 160 && SAFE_SEGMENT.test(name) && !name.includes('..');
}

/**
 * FS-SEC-2: resolves a relative POSIX path under root and rejects anything
 * that escapes it.
 */
function resolveInside(root, rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.includes('\0') || path.isAbsolute(rel) || rel.includes('\\')) {
    throw Object.assign(new Error(`Unsafe path: ${rel}`), { code: 'UNSAFE_PATH' });
  }
  const parts = rel.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw Object.assign(new Error(`Unsafe path: ${rel}`), { code: 'UNSAFE_PATH' });
  }
  const resolved = path.resolve(root, ...parts);
  const base = path.resolve(root);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw Object.assign(new Error(`Unsafe path: ${rel}`), { code: 'UNSAFE_PATH' });
  }
  return resolved;
}

module.exports = { assignBases, idKey, isSafeFileName, resolveInside, sha256 };
