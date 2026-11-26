'use strict';
// Config file access and the interactive console prompt that sets the password.
const fs = require('node:fs');
const readline = require('node:readline');
const { hashPassword } = require('./auth');

const MIN_LENGTH = 6;

function loadConfig(file) {
  try {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return cfg && typeof cfg === 'object' ? cfg : {};
  } catch {
    return {};
  }
}

function saveConfig(file, cfg) {
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
}

// Reads one line from the console without echoing what is typed.
function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let prompted = false;
    rl._writeToOutput = (s) => {
      if (!prompted) {
        process.stdout.write(s);
        prompted = true;
      } else if (/[\r\n]/.test(s)) process.stdout.write('\n');
    };
    rl.on('SIGINT', () => {
      process.stdout.write('\n');
      process.exit(130);
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function setPasswordInteractive(configFile) {
  let password;
  for (;;) {
    password = await askHidden(`New panel password (at least ${MIN_LENGTH} characters): `);
    if (password.length < MIN_LENGTH) {
      console.log('Too short, try again.');
      continue;
    }
    const again = await askHidden('Repeat the password: ');
    if (again !== password) {
      console.log('The passwords do not match, try again.');
      continue;
    }
    break;
  }
  const cfg = loadConfig(configFile);
  delete cfg.token; // retired access-token scheme
  cfg.passwordHash = hashPassword(password);
  saveConfig(configFile, cfg);
  return cfg;
}

module.exports = { loadConfig, saveConfig, setPasswordInteractive, MIN_LENGTH };
