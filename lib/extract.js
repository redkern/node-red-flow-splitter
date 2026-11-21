'use strict';

// FS-FMT-8: code is extracted from the node into its own file and the node
// keeps {"$file": "<name>"} in its place. Content is stored byte-exact.

const FILE_REF = '$file';
const RAW_REF = '$raw';

/**
 * @param {Record<string, unknown>} node
 * @returns {Array<{ key: string, suffix: string }>}
 */
function extractionsFor(node) {
  const out = [];
  const push = (key, suffix) => {
    // Only well-formed strings: a lone surrogate can't be stored as UTF-8.
    if (typeof node[key] === 'string' && node[key].length > 0 && node[key].isWellFormed()) out.push({ key, suffix });
  };
  switch (node.type) {
    case 'function':
      push('func', '.js');
      push('initialize', '.initialize.js');
      push('finalize', '.finalize.js');
      break;
    case 'template':
      push('template', node.format === 'handlebars' ? '.mustache' : '.html');
      break;
    case 'ui-template': // Dashboard 2
      push('format', '.vue');
      break;
    case 'ui_template': // Dashboard 1
      push('format', '.html');
      break;
    default:
      break;
  }
  push('info', '.md');
  return out;
}

function singleKey(value, key) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 1 && Object.hasOwn(value, key);
}

function isFileRef(value) {
  return singleKey(value, FILE_REF) && typeof value[FILE_REF] === 'string';
}

/**
 * Node values that would be mistaken for a reference on rebuild are wrapped
 * as {"$raw": value} so the split stays lossless.
 */
function needsEscape(value) {
  return singleKey(value, FILE_REF) || singleKey(value, RAW_REF);
}

function isRaw(value) {
  return singleKey(value, RAW_REF);
}

module.exports = { extractionsFor, isFileRef, needsEscape, isRaw, FILE_REF, RAW_REF };
