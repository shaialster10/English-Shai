// version.json must match VERSION in js/app.js, otherwise the auto-update check misfires.
// Run: node tests/version.test.mjs
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
const v = app.match(/const VERSION = '([^']+)'/)[1];
const j = JSON.parse(readFileSync(new URL('../version.json', import.meta.url), 'utf8')).version;
assert.equal(j, v, `version.json (${j}) != app.js VERSION (${v})`);
console.log('version OK', v);
