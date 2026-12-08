#!/usr/bin/env node
// Syntax check for all JavaScript files (server and browser): npm run check

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dirs = ['src', 'public/js', 'scripts'];
const files = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.js')) files.push(full);
  }
};
for (const d of dirs) walk(path.join(root, d));

let failed = 0;
for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) {
    failed++;
    console.error(res.stderr);
  }
}
console.log(failed ? `${failed} of ${files.length} files have syntax errors.` : `All ${files.length} files OK.`);
process.exit(failed ? 1 : 0);
