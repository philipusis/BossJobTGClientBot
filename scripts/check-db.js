import { localSettings, verifyWindows } from '../test/local-db.js';
import { createDatabase } from '../src/db.js';
import { safeCode } from '../src/logger.js';

let db;
try {
  const settings = localSettings(); db = createDatabase(settings.db);
  await verifyWindows(db);
  console.log('SELECT 1: OK. Сервер PostgreSQL Windows, БД jobstgbot. Изменений нет.');
  const { rows: [state] } = await db.query(`SELECT
    to_regclass('public.admins') IS NOT NULL AS admins,
    ARRAY(SELECT tablename::text FROM pg_tables WHERE schemaname='public' AND tablename=ANY($1::text[])) AS tables`,
  ['services admins executors executor_services requests invitations notifications telegram_updates'.split(' ')]);
  console.log(`Таблиц проекта: ${state.tables.length}/8.`);
  if (state.admins) {
    const { rows: [result] } = await db.query('SELECT count(*)::int AS count FROM public.admins WHERE active AND notify_new_requests');
    console.log(`Активных подписчиков на новые запросы: ${result.count}.`);
  }
} catch (error) {
  console.error(`Проверка БД не пройдена: ${safeCode(error)}. Проверьте локальные TEST_* и DATABASE_URL.`);
  process.exitCode = 1;
} finally { await db?.end(); }
