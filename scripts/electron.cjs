#!/usr/bin/env node
'use strict';

/*
 * Starts Electron with ELECTRON_RUN_AS_NODE taken out of its environment.
 *
 *   node scripts/electron.cjs test/window.test.cjs
 *
 * With that variable set (some terminals and every tool belt run set it),
 * Electron starts as plain Node and the window test fails with nothing to say
 * why. The npm scripts used to clear it with `env -u`, which Windows does not
 * have, so this does the same thing in a way every platform can run.
 */

const { spawn } = require('node:child_process');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

// The electron package exports the path to its binary when required from Node.
const child = spawn(require('electron'), process.argv.slice(2), { stdio: 'inherit', env, windowsHide: false });

child.on('error', (err) => {
  process.stderr.write(`Could not start Electron: ${err.message}\n`);
  process.exit(1);
});
child.on('close', (code, signal) => {
  process.exit(code === null ? (signal === 'SIGINT' ? 130 : 1) : code);
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => child.kill(signal));
}
