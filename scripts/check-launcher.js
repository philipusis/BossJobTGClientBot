import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, chmodSync, rmSync, linkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';

const source = resolve(process.argv[2] || '../../start-client.sh');
const dir = mkdtempSync(join(tmpdir(), 'client-launcher-'));
const client = join(dir, 'bots/client');
try {
  mkdirSync(join(client, 'node_modules/pg'), { recursive: true });
  writeFileSync(join(client, 'node_modules/pg/package.json'), '{}');
  copyFileSync(source, join(dir, 'start-client.sh')); chmodSync(join(dir, 'start-client.sh'), 0o755);
  mkdirSync(join(client, 'logs'));
  writeFileSync(join(client, 'logs/client.log'), 'OLD_LOG\n');
  linkSync(join(client, 'logs/client.log'), join(dir, 'old-log'));
  writeFileSync(join(client, 'index.js'), "console.log('APPEND_OUT'); console.error('APPEND_ERR'); process.exitCode=7;\n");
  for (let i = 0; i < 2; i++) {
    const result = spawnSync(join(dir, 'start-client.sh'), [], { cwd: '/', encoding: 'utf8' });
    assert.equal(result.status, 7);
  }
  let log = readFileSync(join(client, 'logs/client.log'), 'utf8');
  assert.equal((log.match(/APPEND_OUT/g) || []).length, 1); assert.equal((log.match(/APPEND_ERR/g) || []).length, 1);
  assert.ok(!log.includes('OLD_LOG'));
  assert.equal(readFileSync(join(dir, 'old-log'), 'utf8'), 'OLD_LOG\n', 'old log must be unlinked, not truncated');
  writeFileSync(join(client, 'index.js'), "process.on('SIGTERM',()=>{console.log('TERM_RECEIVED'); process.exit(0)}); console.log('LISTENING'); setInterval(()=>{},1000);\n");
  const child = spawn(join(dir, 'start-client.sh'), [], { cwd: '/', stdio: 'ignore' });
  const exit = once(child, 'exit');
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      let current = '';
      try { current = readFileSync(join(client, 'logs/client.log'), 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (current.includes('LISTENING')) { ready = true; break; }
      await setTimeout(10);
    }
    assert.ok(ready); child.kill('SIGTERM'); assert.equal((await exit)[0], 0);
    log = readFileSync(join(client, 'logs/client.log'), 'utf8'); assert.ok(log.includes('TERM_RECEIVED'));
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); }
  // Dependency checks and incompatible Node major are tested without real API.
  rmSync(join(client, 'node_modules'), { recursive: true });
  assert.equal(spawnSync(join(dir, 'start-client.sh'), [], { encoding: 'utf8' }).status, 1);
  const bin = join(dir, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'node'), '#!/bin/sh\necho 24\n'); chmodSync(join(bin, 'node'), 0o755);
  const wrong = spawnSync(join(dir, 'start-client.sh'), [], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  assert.equal(wrong.status, 1); assert.ok(wrong.stderr.includes('Node.js 22'));
  console.log('Launcher: относительный путь, Node 22, зависимости, удаление старого лога, stdout/stderr, exit code и SIGTERM — OK.');
} finally { rmSync(dir, { recursive: true, force: true }); }
