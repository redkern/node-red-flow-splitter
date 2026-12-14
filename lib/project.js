'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { CONFIG_FILE, LEGACY_CONFIG_FILE, DEFAULTS } = require('./constants.js');

async function readJson(file) {
  let value;
  try {
    value = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    return { __invalid: error.message };
  }
  // Only a JSON object is a valid config or package file.
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { __invalid: 'expected a JSON object' };
  return value;
}

/**
 * FS-PRJ-1: the directory the plugin works in. With Node-RED Projects it is
 * the active project's directory, otherwise the directory of the flow file.
 * Uses settings only (no private runtime API).
 * @returns {Promise<{ dir: string, flowFile: string, project: string | null }>}
 */
async function resolveProject(RED, override) {
  const settings = RED.settings || {};
  if (override) {
    const dir = path.resolve(override);
    const pkg = await readJson(path.join(dir, 'package.json'));
    return { dir, flowFile: pkg?.['node-red']?.settings?.flowFile || 'flows.json', project: null };
  }
  const userDir = settings.userDir || process.cwd();
  const projectsCfg = settings.editorTheme?.projects;
  let active = null;
  if (projectsCfg?.enabled) {
    try {
      active = typeof settings.get === 'function' ? settings.get('projects')?.activeProject || null : null;
    } catch {
      active = null;
    }
  }
  if (active) {
    const projectsDir = projectsCfg.path ? path.resolve(projectsCfg.path) : path.join(userDir, 'projects');
    const dir = path.join(projectsDir, active);
    const pkg = await readJson(path.join(dir, 'package.json'));
    return { dir, flowFile: pkg?.['node-red']?.settings?.flowFile || 'flows.json', project: active };
  }
  const flowFile = settings.flowFile || `flows_${os.hostname()}.json`;
  if (path.isAbsolute(flowFile)) return { dir: path.dirname(flowFile), flowFile: path.basename(flowFile), project: null };
  return { dir: userDir, flowFile, project: null };
}

/**
 * Project-level format settings from .config.redkern-splitter.json.
 * FS-FMT-0: any fileFormat other than "json" falls back to JSON with a warning.
 * Section 8 step 2: a legacy .config.flow-splitter.json is translated.
 * @returns {Promise<{ config: { destinationFolder: string, fileFormat: 'json', extractCode: boolean, ignorePositionChanges: boolean, collapseMetadataDiff: boolean }, warnings: string[], legacy: object | null, exists: boolean, toWrite: string | null }>}
 */
async function loadProjectConfig(dir) {
  const warnings = [];
  const current = await readJson(path.join(dir, CONFIG_FILE));
  let legacy = null;
  let source = current;
  let toWrite = null;
  if (current === undefined) {
    const old = await readJson(path.join(dir, LEGACY_CONFIG_FILE));
    if (old !== undefined && !old.__invalid) {
      legacy = old;
      source = {
        fileFormat: 'json',
        destinationFolder: old.destinationFolder,
        extractCode: old.extractFunctionsTemplates
      };
    } else {
      source = {};
    }
  } else if (current.__invalid) {
    warnings.push(`${CONFIG_FILE} is not valid JSON (${current.__invalid}); using defaults`);
    source = {};
  }
  const config = {
    destinationFolder: DEFAULTS.destinationFolder,
    fileFormat: 'json',
    extractCode: DEFAULTS.extractCode,
    ignorePositionChanges: false,
    collapseMetadataDiff: false
  };
  if (typeof source.destinationFolder === 'string' && source.destinationFolder.trim()) {
    const folder = source.destinationFolder.trim();
    if (path.isAbsolute(folder) || folder.split(/[\\/]/).includes('..')) warnings.push(`destinationFolder "${folder}" must stay inside the project; using "src"`);
    else config.destinationFolder = folder.replace(/[\\/]+$/, '');
  }
  if (source.fileFormat !== undefined && source.fileFormat !== 'json') {
    warnings.push(`fileFormat "${source.fileFormat}" is not supported in 1.0.0; using json`);
  }
  if (typeof source.extractCode === 'boolean') config.extractCode = source.extractCode;
  for (const key of ['ignorePositionChanges', 'collapseMetadataDiff']) {
    if (typeof source[key] === 'boolean') config[key] = source[key];
    else if (source[key] !== undefined) warnings.push(`${key} must be a boolean; using false`);
  }
  if (config.ignorePositionChanges) {
    warnings.push('ignorePositionChanges is enabled: src/ may contain stale node positions; build and reload from src/ can restore an outdated layout');
  }
  if (legacy) {
    const known = new Set(['fileFormat', 'destinationFolder', 'extractFunctionsTemplates', 'tabsOrder', 'restoreFunctionsTemplates', 'enableArtifact', 'fastJsonSplit']);
    const dropped = Object.keys(legacy).filter((key) => !['destinationFolder', 'extractFunctionsTemplates'].includes(key) && known.has(key));
    toWrite = `${JSON.stringify({ ...config, migratedFrom: LEGACY_CONFIG_FILE, droppedOptions: dropped }, null, 2)}\n`;
  }
  return { config, warnings, legacy, exists: current !== undefined, toWrite };
}

/** FS-PRJ-4: keep flows.json out of review diffs. Returns new content or null. */
function gitattributesUpdate(existing, flowFile) {
  const line = `${flowFile} -diff linguist-generated=true`;
  const text = existing || '';
  if (text.split(/\r?\n/).some((entry) => entry.trim() === line)) return null;
  return `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`;
}

function metadataAttributesUpdate(existing, destinationFolder, enabled) {
  const start = '# BEGIN redkern-splitter metadata diff';
  const end = '# END redkern-splitter metadata diff';
  const text = existing || '';
  const lines = text.split('\n');
  const first = lines.indexOf(start);
  const last = lines.indexOf(end);
  if ((first === -1) !== (last === -1) || (first !== -1 && (last < first || lines.lastIndexOf(start) !== first || lines.lastIndexOf(end) !== last))) {
    throw new Error('Invalid redkern-splitter metadata block in .gitattributes');
  }
  if (first !== -1) lines.splice(first, last - first + 1);
  let result = lines.join('\n');
  if (enabled) {
    if (result && !result.endsWith('\n')) result += '\n';
    const root = `/${destinationFolder}/.redkern-splitter`;
    result += `${start}\n${JSON.stringify(`${root}/manifest.json`)} gitlab-generated\n${JSON.stringify(`${root}/audit.jsonl`)} gitlab-generated\n${end}\n`;
  }
  return result === text ? null : result;
}

module.exports = { resolveProject, loadProjectConfig, gitattributesUpdate, metadataAttributesUpdate, readJson };
