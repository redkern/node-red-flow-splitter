'use strict';

// Runs one real Node-RED instance in a child process for integration tests.
// Config comes as JSON in argv[2]; the parent talks to it over HTTP and IPC.

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const RED = require('node-red');

const options = JSON.parse(process.argv[2]);

async function main() {
  const app = express();
  const server = http.createServer(app);
  const settings = {
    userDir: options.userDir,
    flowFile: 'flows.json',
    httpAdminRoot: '/',
    httpNodeRoot: '/api',
    uiPort: 0,
    credentialSecret: false,
    logging: { console: { level: options.logLevel || 'warn', audit: false } },
    editorTheme: { tours: false, projects: { enabled: Boolean(options.projects) } },
    telemetry: { enabled: false },
    diagnostics: { enabled: false },
    ...(options.settings || {})
  };
  if (options.adminAuth !== false) {
    settings.adminAuth = {
      type: 'credentials',
      users: [
        { username: 'admin', password: options.passwordHash, permissions: '*' },
        { username: 'reader', password: options.passwordHash, permissions: 'read' }
      ]
    };
    // A static read-only token (as a monitoring flow would use).
    if (options.staticReadToken) {
      settings.adminAuth.tokens = (token) => Promise.resolve(token === options.staticReadToken ? { username: 'monitor', permissions: 'read' } : null);
    }
  }
  RED.init(server, settings);
  app.use('/', RED.httpAdmin);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await RED.start();
  process.on('message', (msg) => {
    if (msg && msg.emit) RED.events.emit(msg.emit, msg.payload);
    if (msg && msg.stop) RED.stop().then(() => process.exit(0));
  });
  process.send({ ready: true, port: server.address().port });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

void path;
