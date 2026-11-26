'use strict';
// npm run password: sets a new panel password and signs out every device.
const fs = require('node:fs');
const path = require('node:path');
const { setPasswordInteractive } = require('../lib/password');

const ROOT = path.join(__dirname, '..');

(async () => {
  if (!process.stdin.isTTY) {
    console.error('Run this command in an interactive terminal.');
    process.exit(1);
  }
  await setPasswordInteractive(path.join(ROOT, 'config.json'));
  fs.rmSync(path.join(ROOT, 'sessions.json'), { force: true });
  console.log('Password saved. Every device was signed out.');
  console.log('If the server is running, restart it so the change takes effect.');
})();
