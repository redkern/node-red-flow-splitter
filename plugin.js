'use strict';

/**
 * @redkern/node-red-flow-splitter runtime plugin.
 * Splits the active flows into deterministic files under src/ after every
 * deploy. The editor part (sidebar) lives in plugin.html.
 */
module.exports = function (RED) {
  const { start } = require('./lib/runtime.js');
  try {
    start(RED);
  } catch (error) {
    // A broken plugin must never stop Node-RED from starting.
    RED.log.error(`[redkern:splitter] [redkern-flow-splitter] failed to start: ${error.message}`);
  }
};
