import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checks = [];
const pass = (name) => { checks.push({ name, ok: true }); };
const fail = (name, detail) => { checks.push({ name, ok: false, detail }); };
const run = (args) => spawnSync(process.execPath, args, { encoding: 'utf8' });

for (const rel of ['backend/server.js', 'scripts/configure-android.mjs']) {
  const r = run(['--check', path.join(root, rel)]);
  r.status === 0 ? pass(`${rel} syntax`) : fail(`${rel} syntax`, r.stderr || r.stdout);
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tivo-v14-check-'));
for (const rel of ['frontend/tivo-one.html', 'frontend/vortex-core.html']) {
  const html = fs.readFileSync(path.join(root, rel), 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  if (!scripts.length) { fail(`${rel} inline script`, 'No plain inline <script> block found'); continue; }
  let allOk = true;
  for (let i = 0; i < scripts.length; i++) {
    const file = path.join(temp, `${path.basename(rel)}-${i}.js`);
    fs.writeFileSync(file, scripts[i]);
    const r = run(['--check', file]);
    if (r.status !== 0) { allOk = false; fail(`${rel} inline script #${i + 1}`, r.stderr || r.stdout); }
  }
  if (allOk) pass(`${rel} inline script syntax`);
}

try {
  JSON.parse(fs.readFileSync(path.join(root, 'firebase.json'), 'utf8'));
  pass('firebase.json JSON');
} catch (e) { fail('firebase.json JSON', e.message); }

const render = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');
if (/^\s*databases\s*:/m.test(render)) fail('Render database preservation', 'render.yaml contains a databases: resource; do not deploy this Blueprint');
else pass('Render has no database-creation resource');

const envExample = fs.readFileSync(path.join(root, 'backend/.env.example'), 'utf8');
const envNames = [...fs.readFileSync(path.join(root, 'backend/server.js'), 'utf8').matchAll(/process\.env\.([A-Z0-9_]+)/g)].map(m => m[1]);
const missingEnv = [...new Set(envNames)].filter(k => !new RegExp(`^${k}=`, 'm').test(envExample));
missingEnv.length ? fail('backend env example coverage', `Missing: ${missingEnv.join(', ')}`) : pass('backend env example covers server environment variables');

for (const rel of ['backend/.env', '.env']) {
  if (fs.existsSync(path.join(root, rel))) fail('secret-file exclusion', `${rel} exists in project root; do not package or commit it`);
}
if (!checks.some(c => c.name === 'secret-file exclusion' && !c.ok)) pass('no local .env secret file in bundle');

for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `\n      ${String(c.detail).trim().split('\n').join('\n      ')}` : ''}`);
const failed = checks.filter(c => !c.ok).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed.`);
fs.rmSync(temp, { recursive: true, force: true });
if (failed) process.exitCode = 1;
