import { readFileSync } from 'node:fs';
import { logger } from './logger.js';

const tables = 'services admins executors executor_services requests invitations notifications telegram_updates'.split(' ');
export class SchemaError extends Error {
  constructor() {
    super('Схема PostgreSQL неполная или занята посторонними объектами. Нужна пустая схема либо восемь таблиц проекта. Данные не изменены.');
    this.code = 'SCHEMA_INCOMPLETE';
  }
}
async function inspect(connection) {
  const { rows: [state] } = await connection.query(`SELECT current_schema() AS name,
    ARRAY(SELECT relname::text FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','p')) AS tables,
    (EXISTS(SELECT FROM pg_class WHERE relnamespace=current_schema()::regnamespace)
     OR EXISTS(SELECT FROM pg_proc WHERE pronamespace=current_schema()::regnamespace)
     OR EXISTS(SELECT FROM pg_type WHERE typnamespace=current_schema()::regnamespace)) AS occupied,
    (EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.requests',current_schema()))
      AND attname='client_comment' AND atttypid='text'::regtype AND NOT attisdropped)
     AND (SELECT count(*)=2 FROM pg_constraint WHERE conrelid=to_regclass(format('%I.requests',current_schema()))
       AND conname IN ('requests_at_least_one_contact','requests_comment_length') AND convalidated)
     AND NOT EXISTS(SELECT FROM pg_constraint WHERE conrelid=to_regclass(format('%I.requests',current_schema()))
       AND conname='requests_one_contact')) AS details_ready,
    EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.admins',current_schema()))
      AND attname='notify_new_requests' AND atttypid='boolean'::regtype AND attnotnull AND NOT attisdropped) AS subscriptions_ready,
    EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.admins',current_schema()))
      AND attname='notify_executor_registrations' AND atttypid='boolean'::regtype AND attnotnull AND NOT attisdropped) AS executor_subscriptions_ready`);
  if (!state.name || state.name.startsWith('pg_') || state.name === 'information_schema') throw new SchemaError();
  state.ready = tables.every(name => state.tables.includes(name));
  if (!state.ready && state.occupied) throw new SchemaError();
  return state;
}
export async function ensureSchema(db, {
  readSql = () => readFileSync(new URL('../sql/001_initial.sql', import.meta.url), 'utf8'),
  readMigration = () => readFileSync(new URL('../sql/002_request_details.sql', import.meta.url), 'utf8'),
  readSubscriptionsMigration = () => readFileSync(new URL('../sql/003_admin_request_subscriptions.sql', import.meta.url), 'utf8'),
  readExecutorMigration = () => readFileSync(new URL('../sql/004_executor_registration_subscriptions.sql', import.meta.url), 'utf8')
} = {}) {
  const initial = await inspect(db);
  if (initial.ready && initial.details_ready && initial.subscriptions_ready && initial.executor_subscriptions_ready) return false;
  const connection = await db.connect();
  try {
    await connection.query('BEGIN');
    await connection.query('SELECT pg_advisory_xact_lock(1247035970, hashtext($1))', [initial.name]);
    const current = await inspect(connection);
    if (current.name !== initial.name) throw new SchemaError();
    const changed = !current.ready || !current.details_ready || !current.subscriptions_ready || !current.executor_subscriptions_ready;
    if (changed) {
      logger.info(current.ready ? 'schema_migrating' : 'schema_initializing');
      const scripts = current.ready
        ? [!current.details_ready && readMigration(), !current.subscriptions_ready && readSubscriptionsMigration(), !current.executor_subscriptions_ready && readExecutorMigration()].filter(Boolean)
        : [readSql()];
      const sql = scripts.map(script => script.replace(/^BEGIN;\s*$/m, '').replace(/^COMMIT;\s*$/m, '')
        .replaceAll('public.', `"${current.name.replaceAll('"', '""')}".`)).join('\n');
      await connection.query(sql);
    }
    await connection.query('COMMIT');
    if (changed) logger.info(current.ready ? 'schema_migrated' : 'schema_initialized');
    return changed;
  } catch (error) {
    try { await connection.query('ROLLBACK'); } catch { /* Discard the uncertain session below. */ }
    throw error;
  } finally { connection.release(true); }
}
