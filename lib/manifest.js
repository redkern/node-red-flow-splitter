'use strict';

const { FORMAT_VERSION } = require('./constants.js');
const { sha256 } = require('./naming.js');

/**
 * Canonical state hash: SHA-256 over the sorted (path, SHA-256) pairs of all
 * managed files. src/ is a lossless, deterministic rendering of flows.json, so
 * this hash identifies the canonical flows.json state; the CLI computes the
 * same value from a checkout, which ties an audit record to a commit
 * (FS-AUD-4 fallback).
 * @param {Map<string, string> | Record<string, string>} hashes path -> sha256
 */
function stateHash(hashes) {
  const entries = hashes instanceof Map ? [...hashes.entries()] : Object.entries(hashes);
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256(entries.map(([rel, sha]) => `${rel}\0${sha}\n`).join(''));
}

/** FS-FMT-10 */
function renderManifest({ hashes, flowsRev, flowsAt, host, writtenAt, generator, stateSha256 }) {
  const files = {};
  for (const rel of [...hashes.keys()].sort()) files[rel] = hashes.get(rel);
  return `${JSON.stringify({
    formatVersion: FORMAT_VERSION,
    generator,
    stateSha256: stateSha256 || stateHash(hashes),
    flowsRev: flowsRev || null,
    // When this pod received the flows it wrote: orders passes of several pods.
    flowsAt: flowsAt || null,
    writtenAt,
    host,
    files
  }, null, 2)}\n`;
}

function parseManifest(text) {
  if (text == null) return null;
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || typeof value.files !== 'object' || value.files === null) return { invalid: true };
    return value;
  } catch {
    return { invalid: true };
  }
}

module.exports = { stateHash, renderManifest, parseManifest };
