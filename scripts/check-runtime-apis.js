'use strict';

// FS-STD-1 FS-STD-2 FS-STD-3 FS-PERF-2 FS-PRJ-2 FS-UI-1: static guard rails
// for the shipped code.
//  - no require('node-red') and no search for red.js (D10)
//  - only public RED APIs (no RED.runtime, no private _ members)
//  - no synchronous fs calls in runtime code (D6)
//  - no child_process in runtime code: the plugin never commits (FS-PRJ-2)
//  - no flows-file-manager (FS-STD-3)
//  - editor code uses no internal DOM selectors of the Node-RED editor

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const runtimeFiles = ['plugin.js', ...fs.readdirSync(path.join(root, 'lib')).map((f) => `lib/${f}`)];
const allShipped = [...runtimeFiles, 'bin/redkern-flow-splitter.js'];
const problems = [];

const rules = [
  { files: allShipped, re: /require\(\s*['"]node-red['"]\s*\)/, msg: "require('node-red') is forbidden" },
  { files: allShipped, re: /red\.js/, msg: 'searching for red.js is forbidden' },
  { files: allShipped, re: /flows-file-manager/, msg: 'flows-file-manager must not be used' },
  { files: runtimeFiles, re: /RED\.runtime\b|RED\._[a-z]|\bRED\.nodes\.getFlows\b/, msg: 'private RED API' },
  { files: runtimeFiles, re: /\b(readFileSync|writeFileSync|existsSync|statSync|lstatSync|mkdirSync|readdirSync|renameSync|unlinkSync|appendFileSync|rmSync|openSync)\b/, msg: 'synchronous fs call in runtime code' },
  { files: runtimeFiles, re: /require\(\s*['"](node:)?child_process['"]\s*\)/, msg: 'child_process in runtime code (the plugin never runs git)' },
  { files: ['plugin.html'], re: /<style|style="/, msg: 'styles belong in resources/plugin.css' },
  { files: ['plugin.html'], re: /\$\(\s*['"][#.]red-ui-(?!button)/, msg: 'internal editor selector in plugin.html' },
  { files: ['plugin.html', 'resources/plugin.css'], re: /^(?!\s*--redkern-splitter-[a-z-]+:).*#[0-9a-fA-F]{3,6}\b/, msg: 'hard-coded colour outside the redkern colour tokens' }
];

for (const rule of rules) {
  for (const rel of rule.files) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    text.split('\n').forEach((line, i) => {
      if (rule.re.test(line) && !/check-runtime-apis: allow/.test(line)) problems.push(`${rel}:${i + 1}: ${rule.msg}\n    ${line.trim()}`);
    });
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
  if (pkg[field] && Object.hasOwn(pkg[field], 'node-red')) problems.push(`package.json: node-red must only be a devDependency (found in ${field})`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`runtime API check: ${allShipped.length + 2} files ok`);
