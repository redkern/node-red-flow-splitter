'use strict';

const http = require('node:http');
const https = require('node:https');
const { scanSrc } = require('./scan.js');
const { assemble } = require('./build.js');

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** Where this Node-RED's own Admin API listens (public settings and RED.server only). */
function adminEndpoint(RED) {
  const settings = RED.settings || {};
  const address = typeof RED.server?.address === 'function' ? RED.server.address() : null;
  const port = (address && typeof address === 'object' && address.port) || settings.uiPort || 1880;
  const configured = settings.uiHost;
  const host = configured && !['0.0.0.0', '::'].includes(configured) ? configured : '127.0.0.1';
  const root = typeof settings.httpAdminRoot === 'string' ? settings.httpAdminRoot : '/';
  const base = root.endsWith('/') ? root : `${root}/`;
  return { protocol: settings.https ? 'https:' : 'http:', host, port, path: `${base}flows` };
}

function postJson(endpoint, headers, body, timeoutMs, signal) {
  const transport = endpoint.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request({
      protocol: endpoint.protocol,
      host: endpoint.host,
      port: endpoint.port,
      path: endpoint.path,
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      // Only our own process on the loopback interface is contacted.
      rejectUnauthorized: !LOOPBACK.has(endpoint.host),
      timeout: timeoutMs,
      signal
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(Object.assign(new Error('Admin API request timed out'), { code: 'ETIMEDOUT' })));
    request.on('error', reject);
    request.end(body);
  });
}

/**
 * FS-REL-1 / FS-REL-2: build flows from src/ and deploy them through the
 * public Admin API (POST /flows, API v2, rev) with the caller's own token.
 */
async function reloadFromSrc({ fsx, RED, headers: forward = {}, rev, timeoutMs = 30_000, signal }) {
  const scan = await scanSrc(fsx, { keepContent: true });
  if (!scan.exists) throw Object.assign(new Error('src/ does not exist'), { code: 'SRC_MISSING', status: 409 });
  const { flows } = assemble(scan.files);
  const headers = { ...forward, 'node-red-api-version': 'v2', 'node-red-deployment-type': 'full' };
  if (signal?.aborted) throw Object.assign(new Error('reload aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
  const body = JSON.stringify(rev ? { flows, rev } : { flows });
  const response = await postJson(adminEndpoint(RED), headers, body, timeoutMs, signal);
  let parsed = null;
  try { parsed = JSON.parse(response.body); } catch { parsed = null; }
  return { status: response.status, rev: parsed?.rev || null, nodes: flows.length };
}

module.exports = { reloadFromSrc, adminEndpoint };
