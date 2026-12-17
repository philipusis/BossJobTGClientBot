import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { config, loadLocalEnv } from '../src/config.js';
import { createDatabase } from '../src/db.js';
import { readFileSync } from 'node:fs';

export function localSettings() {
  const env = loadLocalEnv();
  const settings = config(env, { databaseOnly: true });
  const url = new URL(settings.db.connectionString), host = url.hostname;
  const privateHost = host === 'localhost' || host === '[::1]' || (isIP(host) === 4 &&
    (/^(127\.|10\.|192\.168\.)/.test(host) || (host.startsWith('172.') && +host.split('.')[1] >= 16 && +host.split('.')[1] <= 31)));
  if (!privateHost || url.pathname !== '/jobstgbot' || env.TEST_WINDOWS_PG_HOST !== host || env.TEST_LOCAL_DB_CONFIRMED !== 'true') {
    throw new Error('Для тестов нужна подтверждённая локальная PostgreSQL Windows, БД jobstgbot, TEST_WINDOWS_PG_HOST и TEST_LOCAL_DB_CONFIRMED=true.');
  }
  return settings;
}
export async function verifyWindows(db) {
  await db.query('SELECT 1');
  const { rows: [server] } = await db.query('SELECT version() AS version');
  if (!/Visual C\+\+|mingw|windows/i.test(server.version)) throw new Error('Тесты разрешены только на PostgreSQL Windows-хоста');
}
export async function localDatabase({ empty = false } = {}) {
  const settings = localSettings();
  const owner = createDatabase({ ...settings.db, max: 1 });
  const schema = 'client_test_' + randomBytes(8).toString('hex');
  const options = `-c search_path=${schema},pg_catalog`;
  const db = createDatabase({ ...settings.db, options });
  let created = false;
  try {
    await verifyWindows(owner);
    await owner.query(`CREATE SCHEMA ${schema}`); created = true;
    if (!empty) await db.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8').replaceAll('public.', `"${schema}".`));
  } catch (error) {
    if (created) await owner.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end(); await owner.end();
    throw Object.assign(new Error('Не удалось подготовить тестовую схему PostgreSQL Windows'), { code: error.code });
  }
  return { db, schema, settings, options,
    async close({ ended = false } = {}) {
      if (!ended) await db.end();
      try { await owner.query(`DROP SCHEMA ${schema} CASCADE`); }
      finally { await owner.end(); }
    }
  };
}
