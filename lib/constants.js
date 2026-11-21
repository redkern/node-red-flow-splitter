'use strict';

// FS-FMT-0, FS-FMT-10: the only on-disk format of 1.0.0.
const FORMAT_VERSION = '1.0.0';

const PLUGIN_ID = 'redkern-flow-splitter';
const DOMAIN = 'splitter';
const CONFIG_FILE = '.config.redkern-splitter.json';
const LEGACY_CONFIG_FILE = '.config.flow-splitter.json';
const LEGACY_PLUGIN_ID = 'node-red-contrib-flow-splitter-extended';

const META_DIR = '.redkern-splitter';
const MANIFEST_FILE = `${META_DIR}/manifest.json`;
const AUDIT_FILE = `${META_DIR}/audit.jsonl`;
const LOCK_FILE = `${META_DIR}/lock`;
const TABS_ORDER_FILE = 'tabs-order.json';

const UNIT_DIRS = Object.freeze({ tab: 'tabs', subflow: 'subflows', config: 'config-nodes' });
const MANAGED_DIRS = Object.freeze(Object.values(UNIT_DIRS));

const TMP_PREFIX = '.rks-tmp-';

const DEFAULTS = Object.freeze({
  destinationFolder: 'src',
  fileFormat: 'json',
  extractCode: true,
  onDrift: 'report',
  concurrency: 8,
  reloadEnabled: false,
  auditMaxBytes: 10 * 1024 * 1024,
  auditKeep: 10,
  lockRefreshMs: 10_000,
  lockStaleMs: 60_000,
  sliceMs: 4
});

module.exports = {
  FORMAT_VERSION,
  PLUGIN_ID,
  DOMAIN,
  CONFIG_FILE,
  LEGACY_CONFIG_FILE,
  LEGACY_PLUGIN_ID,
  META_DIR,
  MANIFEST_FILE,
  AUDIT_FILE,
  LOCK_FILE,
  TABS_ORDER_FILE,
  UNIT_DIRS,
  MANAGED_DIRS,
  TMP_PREFIX,
  DEFAULTS
};
