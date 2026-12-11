'use strict';

// FS-STD-2: the published tarball contains exactly the whitelisted files and
// the package metadata follows https://nodered.org/docs/creating-nodes/packaging
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const problems = [];

const out = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' }));
const files = out[0].files.map((f) => f.path).sort();
const allowed = (rel) => rel === 'package.json' ||
  ['plugin.js', 'plugin.html', 'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE', 'SECURITY.md', 'RELEASING.md', 'bin/redkern-flow-splitter.js'].includes(rel) ||
  /^lib\/[a-z-]+\.js$/.test(rel) || /^resources\/[a-z-]+\.css$/.test(rel) || /^icons\/[a-z-]+\.(svg|png)$/.test(rel) || /^examples\/\d{2}-[a-z0-9-]+\.json$/.test(rel) || /^locales\/[a-zA-Z-]+\/plugin\.json$/.test(rel);
for (const rel of files) if (!allowed(rel)) problems.push(`unexpected file in package: ${rel}`);
for (const required of ['plugin.js', 'plugin.html', 'README.md', 'LICENSE', 'NOTICE', 'CHANGELOG.md', 'SECURITY.md', 'locales/en-US/plugin.json', 'bin/redkern-flow-splitter.js', 'resources/plugin.css', 'icons/redkern-splitter.svg', 'examples/01-what-gets-split.json', 'examples/02-drift-check.json']) {
  if (!files.includes(required)) problems.push(`missing from package: ${required}`);
}
if (files.includes('locales/uk/plugin.json')) problems.push('Ukrainian locale must not be included');

if (!/^@[a-z0-9-]+\//.test(pkg.name)) problems.push('package name must be scoped');
if (!pkg.keywords?.includes('node-red')) problems.push('keywords must contain node-red');
if (!pkg['node-red']?.version) problems.push('node-red.version is required');
if (pkg['node-red']?.version !== '>=4.1.0 <6.0.0') problems.push('node-red.version must be ">=4.1.0 <6.0.0"');
if (!pkg['node-red']?.plugins?.['redkern-flow-splitter']) problems.push('node-red.plugins.redkern-flow-splitter is required');
if (pkg['node-red']?.nodes) problems.push('the plugin registers no node types');
if (pkg.engines?.node !== '>=22') problems.push('engines.node must be >=22');
if (pkg.license !== 'Apache-2.0') problems.push('license must be Apache-2.0');
if (pkg.publishConfig?.provenance !== true) problems.push('publishConfig.provenance must be true');
if (pkg.dependencies?.['node-red'] || pkg.peerDependencies?.['node-red']) problems.push('node-red must only be a devDependency');
if (!pkg.bin?.['redkern-flow-splitter']) problems.push('bin redkern-flow-splitter is required');

const changelog = require('node:fs').readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
if (!new RegExp(`^## ${pkg.version.replace(/\./g, '\\.')} - \\d{4}-\\d{2}-\\d{2}$`, 'm').test(changelog)) problems.push(`CHANGELOG.md has no dated entry "## ${pkg.version} - YYYY-MM-DD"`);
if (pkg.author && /@/.test(JSON.stringify(pkg.author))) problems.push('author must not carry an e-mail address');

// Icons are tiny hand-written SVGs; embedded metadata (e.g. C2PA manifests
// added by file-transfer tools) or scripts must never ship.
for (const rel of files.filter((f) => f.endsWith('.svg'))) {
  const svg = require('node:fs').readFileSync(path.join(root, rel), 'utf8');
  if (svg.length > 2048) problems.push(`${rel} is ${svg.length} bytes; expected a small icon`);
  if (/<metadata|<script|c2pa|on[a-z]+=/i.test(svg)) problems.push(`${rel} contains metadata, scripts or handlers`);
}
const lock = require(path.join(root, 'package-lock.json'));
if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) problems.push('package-lock.json version differs from package.json');

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`pack check: ${files.length} files, metadata ok`);
