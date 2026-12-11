import pg from 'pg';
import { logger } from './logger.js';

export function createDatabase(options) {
  const pool = new pg.Pool(options), metrics = { queries: 0 };
  const query = (target, args) => {
    metrics.queries++;
    return logger.profile('db_query', () => target.query(...args));
  };
  return {
    pool, metrics,
    query: (...args) => query(pool, args),
    connect: () => logger.profile('db_connect', async () => {
      const client = await pool.connect();
      return { query: (...args) => query(client, args), release: discard => client.release(discard),
        on: (...args) => client.on(...args) };
    }),
    end: () => pool.end()
  };
}
export function transaction(db, work) {
  return logger.profile('db_transaction', async () => {
    const connection = await db.connect();
    let discard = false;
    try {
      await connection.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const result = await work(connection);
      await connection.query('COMMIT');
      return result;
    } catch (error) {
      try { await connection.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally { connection.release(discard); }
  });
}
export async function acquireLeadership(db, botId, onLost) {
  const session = await db.connect();
  let lost = false;
  session.on('error', () => { if (!lost) { lost = true; onLost(); } });
  try {
    const { rows: [result] } = await session.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [botId]);
    if (!result.locked) throw Object.assign(new Error('Уже работает другой экземпляр бота'), { code: 'ALREADY_RUNNING' });
  } catch (error) { session.release(true); throw error; }
  return {
    check() {
      if (lost) throw Object.assign(new Error('Потеря соединения блокировки'), { code: 'LEADERSHIP_LOST' });
    },
    close() { lost = true; session.release(true); }
  };
}
