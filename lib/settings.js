'use strict';

const kit = require('@redkern/node-red-kit');
const { DEFAULTS } = require('./constants.js');

// Instance settings: REDKERN_SPLITTER_* environment variables, then
// settings.js `redkern.splitter`, then defaults. Empty values fall through.
const SCHEMA = {
  role: { type: 'enum', values: ['master', 'worker'], default: 'worker', env: 'REDKERN_SPLITTER_ROLE' },
  concurrency: { type: 'int', min: 1, max: 64, default: DEFAULTS.concurrency, env: 'REDKERN_SPLITTER_CONCURRENCY' },
  reloadEnabled: { type: 'bool', default: DEFAULTS.reloadEnabled, env: 'REDKERN_SPLITTER_RELOAD_ENABLED' },
  onDrift: { type: 'enum', values: ['report', 'overwrite'], default: DEFAULTS.onDrift },
  auditMaxBytes: { type: 'int', min: 64 * 1024, max: 1024 * 1024 * 1024, default: DEFAULTS.auditMaxBytes },
  auditKeep: { type: 'int', min: 0, max: 1000, default: DEFAULTS.auditKeep },
  lockStaleMs: { type: 'int', min: 15_000, max: 3_600_000, default: DEFAULTS.lockStaleMs },
  lockRefreshMs: { type: 'int', min: 1_000, max: 600_000, default: DEFAULTS.lockRefreshMs },
  projectDir: { type: 'str' }
};

function isEmpty(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/**
 * @returns {{ ok: true, value: Record<string, any> } | { ok: false, errors: Array<{ field: string, code: string, message: string }> }}
 */
function readSettings(RED) {
  const block = RED.settings?.redkern?.splitter;
  const fromSettings = block && typeof block === 'object' ? block : {};
  const values = {};
  const schema = {};
  for (const [key, definition] of Object.entries(SCHEMA)) {
    const { env, ...rest } = definition;
    schema[key] = rest;
    const envValue = env ? kit.readEnv(env) : undefined;
    values[key] = !isEmpty(envValue) ? envValue : !isEmpty(fromSettings[key]) ? fromSettings[key] : undefined;
  }
  const result = kit.parseConfig(values, schema);
  if (result.ok && result.value.lockRefreshMs * 3 > result.value.lockStaleMs) {
    return { ok: false, errors: [{ field: 'lockRefreshMs', code: 'OUT_OF_RANGE', message: 'lockRefreshMs must be at most a third of lockStaleMs' }] };
  }
  return result;
}

/** settings.js can switch the plugin off too (FS-STD-4 uses the environment). */
function settingsDisabled(RED) {
  const value = RED.settings?.redkern?.splitter?.enabled;
  return value === false || value === 'false' || value === 0 || value === '0';
}

module.exports = { readSettings, settingsDisabled, SCHEMA };
