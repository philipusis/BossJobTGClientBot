import { mkdtempSync, cpSync, rmSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadLocalEnv } from '../src/config.js';
import { localSettings } from '../test/local-db.js';

const source = fileURLToPath(new URL('../', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'jobstgbot-client-standalone-'));
const copy = join(temp, 'bots', 'client');
loadLocalEnv(); localSettings();
const env = { PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot,
  DATABASE_URL: process.env.DATABASE_URL, DATABASE_SSL_MODE: process.env.DATABASE_SSL_MODE,
  DATABASE_CA_FILE: process.env.DATABASE_CA_FILE, TEST_WINDOWS_PG_HOST: process.env.TEST_WINDOWS_PG_HOST,
  TEST_LOCAL_DB_CONFIRMED: process.env.TEST_LOCAL_DB_CONFIRMED, LOG_LEVEL: 'silent',
  CLIENT_BOT_TOKEN: '800000001:fake', EXECUTOR_BOT_TELEGRAM_ID: '800000004', ADMIN_BOT_TELEGRAM_ID: '800000002',
  npm_config_cache: join(temp, 'npm-cache') };
function command(program, args) {
  const result = spawnSync(program, args, { cwd: copy, env, stdio: 'inherit' });
  if (result.status !== 0) throw new Error('Проверка изолированной копии не пройдена');
}
try {
  cpSync(source, copy, { recursive: true, filter: path => !['.git', '.env', 'node_modules', 'logs'].includes(basename(path)) });
  if (existsSync(join(copy, '.env')) || existsSync(join(temp, 'package.json'))) throw new Error('Нарушена изоляция');
  command('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  command('npm', ['run', 'check']);
  command('npm', ['test']);
  command('npm', ['run', 'test:db']);
  // Real entrypoint without .env must reject missing token before DB or API.
  const invalid = spawnSync(process.execPath, ['index.js'], { cwd: copy, env: { ...env, CLIENT_BOT_TOKEN: '' }, encoding: 'utf8' });
  if (invalid.status !== 1 || !invalid.stderr.includes('CLIENT_BOT_TOKEN')) throw new Error('Проверка entrypoint не пройдена');
  console.log('Самостоятельная npm ci, тесты, mock runtime/SIGTERM без .env и проверка index.js: OK.');
} catch {
  console.error('Самостоятельная проверка не пройдена. Подробности — в результатах проверок выше.'); process.exitCode = 1;
} finally { rmSync(temp, { recursive: true, force: true }); }
