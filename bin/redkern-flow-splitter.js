#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const pkg = require('../package.json');
const { FsOps } = require('../lib/fsops.js');
const { scanSrc } = require('../lib/scan.js');
const { assemble } = require('../lib/build.js');
const { compareFlows, compareWithManifest } = require('../lib/verify.js');
const { parseManifest, stateHash } = require('../lib/manifest.js');
const { loadProjectConfig, readJson } = require('../lib/project.js');
const { Splitter } = require('../lib/engine.js');
const { MANIFEST_FILE } = require('../lib/constants.js');

const USAGE = `Usage: redkern-flow-splitter <command> [options]

Commands:
  build     Build flows.json from src/ (FS-CLI-1)
  verify    Check that src/ matches flows.json and its manifest (FS-CLI-2)
  migrate   Convert src/ from the 1.3.x layout to the 1.0.0 format (FS-CLI-3)
  hash      Print the canonical state SHA-256 of src/

Options:
  --project <dir>   Node-RED project directory (default: current directory)
  --flows <file>    Flow file (default: from package.json or flows.json)
  --src <dir>       Split folder (default: destinationFolder from .config.redkern-splitter.json or src)
  --out <file>      build: output file, "-" for stdout (default: the flow file)
  --json            Machine-readable output
  -h, --help        Show this help
  -v, --version     Show the version

Exit codes: 0 success, 1 verification mismatch, 2 usage or runtime error.`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') args.json = true;
    else if (arg === '-h' || arg === '--help') args.help = true;
    else if (arg === '-v' || arg === '--version') args.version = true;
    else if (['--project', '--flows', '--src', '--out'].includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined) throw usageError(`${arg} needs a value`);
      args[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith('-')) throw usageError(`unknown option ${arg}`);
    else args._.push(arg);
  }
  return args;
}

function usageError(message) {
  return Object.assign(new Error(message), { code: 'USAGE' });
}

async function context(args) {
  const dir = path.resolve(args.project || process.cwd());
  const loaded = await loadProjectConfig(dir);
  const pkgJson = await readJson(path.join(dir, 'package.json'));
  const flowFile = args.flows ? path.resolve(args.flows) : path.join(dir, pkgJson?.['node-red']?.settings?.flowFile || 'flows.json');
  const srcDir = args.src ? path.resolve(args.src) : path.join(dir, loaded.config.destinationFolder);
  return { dir, loaded, flowFile, srcDir };
}

async function readFlows(file) {
  const text = await fs.readFile(file, 'utf8');
  const value = JSON.parse(text);
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.flows)) return value.flows;
  throw new Error(`${file} does not contain a flow array`);
}

async function build(args, out) {
  const ctx = await context(args);
  if (ctx.loaded.config.ignorePositionChanges) console.error('Warning: src/ may contain outdated node positions; building from it can restore an outdated layout.');
  const scan = await scanSrc(new FsOps(ctx.srcDir), { keepContent: true });
  if (!scan.exists) throw new Error(`${ctx.srcDir} does not exist`);
  const { flows } = assemble(scan.files);
  const text = `${JSON.stringify(flows, null, 4)}\n`;
  const target = args.out || ctx.flowFile;
  if (target === '-') {
    process.stdout.write(text);
    return 0;
  }
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.writeFile(tmp, text);
  await fs.rename(tmp, target);
  out({ ok: true, nodes: flows.length, file: target }, `Built ${flows.length} nodes into ${target}`);
  return 0;
}

async function verify(args, out) {
  const ctx = await context(args);
  const fsx = new FsOps(ctx.srcDir);
  const scan = await scanSrc(fsx, { keepContent: true });
  if (!scan.exists) throw new Error(`${ctx.srcDir} does not exist`);
  const manifest = parseManifest(await fsx.readText(MANIFEST_FILE));
  const drift = manifest && !manifest.invalid ? compareWithManifest(scan.files, manifest.files) : [{ path: MANIFEST_FILE, kind: manifest ? 'invalid' : 'missing' }];
  // An unreadable flow file is an error (exit 2), not a mismatch.
  const deployed = await readFlows(ctx.flowFile);
  let comparison;
  let buildError = null;
  try {
    const built = assemble(scan.files).flows;
    comparison = compareFlows(built, deployed, { ignorePositionChanges: ctx.loaded.config.ignorePositionChanges });
  } catch (error) {
    buildError = error.issues || error.message;
    comparison = { equal: false };
  }
  const ok = drift.length === 0 && comparison.equal;
  const lines = [];
  if (ok) lines.push(`OK: ${path.relative(ctx.dir, ctx.srcDir) || '.'}/ matches ${path.basename(ctx.flowFile)} (${scan.files.size} files)`);
  else {
    lines.push('MISMATCH');
    for (const item of drift) lines.push(`  drift ${item.kind}: ${item.path}`);
    if (buildError) lines.push(`  build error: ${JSON.stringify(buildError)}`);
    if (comparison.invalid) lines.push(`  ${comparison.invalid} node(s) without a unique string ID in ${path.basename(ctx.flowFile)}`);
    for (const key of ['missing', 'extra', 'changed', 'duplicates']) {
      for (const id of comparison[key] || []) lines.push(`  ${key} node: ${id}`);
    }
    if (ctx.loaded.config.ignorePositionChanges) lines.push(`  node position differences ignored: ${comparison.ignoredPositions?.length || 0}`);
    if (comparison.tabOrderEqual === false) lines.push('  tab order differs');
  }
  out({ ok, drift, comparison, buildError, stateSha256: stateHash(new Map([...scan.files].map(([rel, e]) => [rel, e.sha]))) }, lines.join('\n'));
  return ok ? 0 : 1;
}

async function migrate(args, out) {
  const ctx = await context(args);
  const flows = await readFlows(ctx.flowFile);
  const log = { error: (m) => console.error(m), warn: (m) => console.error(m), info: () => {}, debug: () => {} };
  const engine = new Splitter({ host: os.hostname(), log, generator: `${pkg.name}@${pkg.version}`, settings: { retryOnError: false, lockWaitMs: 120_000 } });
  await engine.setProject({
    dir: ctx.dir,
    flowFile: path.basename(ctx.flowFile),
    project: null,
    config: { ...ctx.loaded.config, destinationFolder: path.relative(ctx.dir, ctx.srcDir) || '.' },
    legacyConfig: ctx.loaded.legacy || {},
    configToWrite: ctx.loaded.toWrite
  });
  const status = await engine.enqueue({ flows, type: 'full', full: true, migration: true, user: os.userInfo().username });
  await engine.close();
  if (status.lastError) throw new Error(status.lastError.message);
  out({ ok: true, lastPass: status.lastPass }, `Migrated: ${status.lastPass?.written || 0} written, ${status.lastPass?.deleted || 0} deleted, ${status.lastPass?.renamed || 0} renamed`);
  return 0;
}

async function hash(args, out) {
  const ctx = await context(args);
  const scan = await scanSrc(new FsOps(ctx.srcDir));
  if (!scan.exists) throw new Error(`${ctx.srcDir} does not exist`);
  const value = stateHash(new Map([...scan.files].map(([rel, e]) => [rel, e.sha])));
  out({ stateSha256: value }, value);
  return 0;
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.version) { console.log(pkg.version); return 0; }
  const command = args._[0];
  if (args.help || !command) { console.log(USAGE); return args.help ? 0 : 2; }
  const out = (data, text) => console.log(args.json ? JSON.stringify(data, null, 2) : text);
  const commands = { build, verify, migrate, hash };
  if (!commands[command]) { console.error(`unknown command ${command}\n\n${USAGE}`); return 2; }
  try {
    return await commands[command](args, out);
  } catch (error) {
    console.error(`redkern-flow-splitter ${command}: ${error.message}`);
    return 2;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = { main };
