'use strict';

// FS-PERF-1 FS-PERF-4 FS-PERF-5: section 6 budgets on the reference project (300 tabs, 30 350 nodes,

const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { makeFlows, tempProject, makeEngine, clone } = require('../test/helpers/fixture.js');

const BUDGETS = {
  'deploy without changes': { writes: 0, renames: 0, ms: 50 },
  'moved one node': { writes: 1, renames: 0, ms: 100 },
  'changed one function': { writes: 3, renames: 0, ms: 100 },
  'renamed a tab': { writes: 2, renames: 1, ms: 100 },
  'pod start without changes': { writes: 0, renames: 0, ms: 3000 }
};
const MAX_BLOCK_MS = 20;

async function measure(fn) {
  // Drop garbage left by the harness (flow clones) so pauses belong to the plugin.
  if (global.gc) global.gc();
  // Warm event loop gap sampler: largest gap between 1 ms ticks.
  let maxGap = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last - 1);
    last = now;
  }, 1);
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  await new Promise((resolve) => setTimeout(resolve, 5));
  last = performance.now();
  maxGap = 0;
  const started = performance.now();
  const status = await fn();
  const ms = performance.now() - started;
  await new Promise((resolve) => setTimeout(resolve, 2));
  clearInterval(timer);
  histogram.disable();
  return { status, ms, blockMs: Math.max(0, maxGap) };
}

function contentWrites(pass) {
  return pass.written;
}

async function main() {
  const flowFile = process.env.REDKERN_SPLITTER_BENCH_FLOW;
  const flows = flowFile ? JSON.parse(await fs.readFile(flowFile, 'utf8')) : makeFlows();
  if (!Array.isArray(flows)) throw new Error('REDKERN_SPLITTER_BENCH_FLOW must contain a Node-RED flow array');
  const benchRoot = process.env.REDKERN_SPLITTER_BENCH_ROOT;
  if (benchRoot && !(await fs.stat(benchRoot)).isDirectory()) throw new Error('REDKERN_SPLITTER_BENCH_ROOT must be an existing directory on the target filesystem');
  const concurrencyValue = process.env.REDKERN_SPLITTER_CONCURRENCY;
  const concurrency = concurrencyValue === undefined ? 8 : Number(concurrencyValue);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) throw new Error('REDKERN_SPLITTER_CONCURRENCY must be an integer from 1 to 64');
  const nodeCount = flows.length;
  const functions = flows.filter((n) => n.type === 'function').length;
  const tabs = flows.filter((n) => n.type === 'tab');
  const movable = flows.find((n) => n.type !== 'tab' && Number.isFinite(n.x) && Number.isFinite(n.y));
  const largestFunction = flows.filter((n) => n.type === 'function' && typeof n.func === 'string')
    .sort((a, b) => Buffer.byteLength(b.func) - Buffer.byteLength(a.func))[0];
  if (!movable || !tabs.length || !largestFunction) throw new Error('Flow must contain a tab, a positioned node and a function node');
  const dir = await tempProject(benchRoot || os.tmpdir());
  const { engine } = makeEngine(dir, { settings: { concurrency } });
  const first = await measure(() => engine.enqueue({ flows, rev: 'r0', boot: true }));
  console.log(`flow: ${tabs.length} tabs, ${nodeCount} nodes, ${functions} functions`);
  console.log(`storage: ${benchRoot ? path.resolve(benchRoot) : 'system temp'}; concurrency: ${concurrency}`);
  console.log(`initial full split: ${first.status.lastPass.written} files in ${Math.round(first.ms)} ms, max event-loop block ${first.blockMs.toFixed(1)} ms`);

  const results = [];
  let current = flows;
  const RUNS = 5;
  // Each scenario runs RUNS times on fresh copies; the median time and the
  // worst event-loop block are reported. One untimed warm-up deploy first,
  // as a running Node-RED has executed this code long before.
  const run = async (name, mutate, extra = {}) => {
    const samples = [];
    for (let i = 0; i < RUNS; i += 1) {
      const next = clone(current);
      const diffIds = mutate(next, i);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const m = await measure(() => engine.enqueue({ flows: next, rev: `${name}-${i}`, type: extra.type || 'flows', diffIds }));
      current = next;
      samples.push(m);
    }
    const sorted = samples.slice().sort((a, b) => a.ms - b.ms);
    const median = sorted[Math.floor(sorted.length / 2)];
    const worst = samples.reduce((acc, m) => (m.status.lastPass.written > acc.status.lastPass.written ? m : acc), samples[0]);
    // Shared CI runners stall now and then: the block budget must hold in 4 of
    // 5 samples (second-highest value); the worst sample is still printed.
    const blocks = samples.map((m) => m.blockMs).sort((a, b) => b - a);
    results.push({ name, status: worst.status, ms: median.ms, blockMs: blocks[1] ?? blocks[0], worstBlockMs: blocks[0] });
  };
  await engine.enqueue({ flows: clone(current), rev: 'warmup', type: 'flows', diffIds: [] });
  await run('deploy without changes', () => []);
  await run('moved one node', (f) => { const n = f.find((x) => x.id === movable.id); n.x += 20; return []; });
  await run('changed one function', (f) => { const n = f.find((x) => x.id === largestFunction.id); n.func += '\n// benchmark edit'; return [n.id]; }, { type: 'nodes' });
  await run('renamed a tab', (f, i) => { const t = f.find((x) => x.id === tabs[0].id); t.label += ` renamed ${i}`; return [t.id]; });
  await fs.writeFile(`${dir}/flows.json`, JSON.stringify(current));

  const podStarts = [];
  for (let i = 0; i < RUNS; i += 1) {
    const bootFlows = clone(current);
    let pod;
    const startup = await measure(async () => {
      pod = makeEngine(dir, { host: `pod-${i}` }).engine;
      await pod.ready;
      return pod.enqueue({ flows: bootFlows, rev: `boot-${i}`, boot: true });
    });
    podStarts.push(startup);
    await pod.close();
  }
  const sortedStarts = podStarts.slice().sort((a, b) => a.ms - b.ms);
  const startupBlocks = podStarts.map((sample) => sample.blockMs).sort((a, b) => b - a);
  results.push({
    name: 'pod start without changes',
    status: podStarts[0].status,
    ms: sortedStarts[Math.floor(sortedStarts.length / 2)].ms,
    blockMs: startupBlocks[1] ?? startupBlocks[0],
    worstBlockMs: startupBlocks[0]
  });

  let failed = false;
  console.log('\nscenario                     content writes  dir renames  src ops (w/rn/rd/rm)   ms      max block ms');
  for (const r of results) {
    const pass = r.status.lastPass;
    const budget = BUDGETS[r.name];
    const writes = contentWrites(pass);
    const ops = pass.ops.src;
    const over = [];
    if (writes > budget.writes) over.push(`writes ${writes} > ${budget.writes}`);
    if (pass.renamed > budget.renames) over.push(`renames ${pass.renamed} > ${budget.renames}`);
    if (r.ms > budget.ms) over.push(`time ${r.ms.toFixed(0)} > ${budget.ms} ms`);
    if (r.blockMs > MAX_BLOCK_MS) over.push(`block ${r.blockMs.toFixed(1)} > ${MAX_BLOCK_MS} ms`);
    if (over.length) failed = true;
    console.log(`${r.name.padEnd(28)} ${String(writes).padStart(14)} ${String(pass.renamed).padStart(12)}  ${`${ops.write}/${ops.rename}/${ops.read}/${ops.unlink}`.padStart(20)} ${r.ms.toFixed(1).padStart(8)} ${r.blockMs.toFixed(1).padStart(12)}${r.worstBlockMs !== undefined && r.worstBlockMs > r.blockMs + 5 ? ` (worst ${r.worstBlockMs.toFixed(0)})` : ''}  ${over.length ? `OVER: ${over.join(', ')}` : 'ok'}`);
  }
  console.log('\ncontent writes exclude manifest.json and audit.jsonl bookkeeping; reads in deploy passes are lock/manifest checks only.');
  await engine.close();
  await fs.rm(dir, { recursive: true, force: true });
  if (failed) {
    console.error('\nBudget exceeded');
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 2;
});
