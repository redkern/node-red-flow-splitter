'use strict';

// Child for the crash test: writes a full split of the reference project and
// tells the parent when writing has started, so the parent can SIGKILL it.
const { makeFlows, makeEngine } = require('./fixture.js');

const dir = process.argv[2];
const flows = makeFlows({ tabs: 120, nodesPerTab: 40, functionsPerTab: 8, configs: 10 });
const { engine } = makeEngine(dir, { host: 'pod-crash' });
const write = engine.fsx.writeAtomic.bind(engine.fsx);
let count = 0;
engine.fsx.writeAtomic = async (rel, content) => {
  count += 1;
  if (count === 200) process.send({ writing: true });
  return write(rel, content);
};
engine.enqueue({ flows, rev: 'crash', boot: true }).then(() => process.send({ done: true }));
