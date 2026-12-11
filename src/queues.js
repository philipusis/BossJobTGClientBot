import { transaction } from './db.js';
import { sanitizeUpdate } from './input.js';
import { logger, safeCode } from './logger.js';
import { retryMs } from './telegram.js';

export async function persistBatch(db, botId, batch) {
  if (!batch.length) return;
  return logger.profile('inbox_batch', async () => {
    const inserted = await transaction(db, async tx => {
      const result = await tx.query(`INSERT INTO telegram_updates(bot_id,update_id,payload)
        SELECT $1,u.update_id,u.payload FROM jsonb_to_recordset($2::jsonb) AS u(update_id bigint,payload jsonb)
        ORDER BY u.update_id ON CONFLICT(bot_id,update_id) DO NOTHING`,
      [botId, JSON.stringify(batch.map(u => ({ update_id: u.update_id, payload: sanitizeUpdate(u) })))]);
      return result.rowCount;
    });
    logger.debug('inbox_batch', { batch_size: batch.length, inserted, duplicates: batch.length - inserted });
  });
}
export async function enqueueReply(tx, botId, chatId, updateId, message) {
  await tx.query(`INSERT INTO notifications(bot_id,recipient_chat_id,event_key,payload)
    VALUES($1,$2,$3,$4) ON CONFLICT(event_key) DO NOTHING`,
  [botId, chatId, `${botId}:${chatId}:client-reply:${updateId}`, { v: 1, type: 'client_reply', ...message }]);
}
export async function recover(db, botId) {
  await transaction(db, async tx => {
    for (const [table, state, event] of [['telegram_updates', 'processing', 'inbox_recovered'], ['notifications', 'sending', 'outbox_recovered']]) {
      const result = await tx.query(`UPDATE ${table} SET status='pending',locked_until=NULL
        WHERE bot_id=$1 AND status=$2 AND locked_until<clock_timestamp()`, [botId, state]);
      if (result.rowCount) logger.warn(event, { count: result.rowCount });
    }
  });
}
export function claimUpdate(db, botId, lease) {
  return transaction(db, async tx => {
    const { rows: [first] } = await tx.query(`SELECT *,next_attempt_at IS NULL OR next_attempt_at<=clock_timestamp() AS ready
      FROM telegram_updates WHERE bot_id=$1 AND status IN ('pending','processing')
      ORDER BY received_at,update_id LIMIT 1 FOR UPDATE`, [botId]);
    if (!first || first.status !== 'pending' || !first.ready) return null;
    const { rows: [row] } = await tx.query(`UPDATE telegram_updates SET status='processing',attempts=attempts+1,
      locked_until=clock_timestamp()+make_interval(secs=>$3) WHERE bot_id=$1 AND update_id=$2 RETURNING *`, [botId, first.update_id, lease]);
    return row;
  });
}
export async function processUpdate(db, row, handler) {
  const afterCommit = await transaction(db, async tx => {
    const { rows: [current] } = await tx.query('SELECT status,attempts FROM telegram_updates WHERE bot_id=$1 AND update_id=$2 FOR UPDATE', [row.bot_id, row.update_id]);
    if (current?.status !== 'processing' || current.attempts !== row.attempts) return;
    const transition = await handler(tx, row);
    await tx.query(`UPDATE telegram_updates SET status='processed',processed_at=clock_timestamp(),locked_until=NULL,last_error=NULL
      WHERE bot_id=$1 AND update_id=$2`, [row.bot_id, row.update_id]);
    return transition;
  });
  afterCommit?.();
}
export async function failUpdate(db, row, error) {
  await db.query(`UPDATE telegram_updates SET status=$4,locked_until=NULL,last_error=$5,
    next_attempt_at=clock_timestamp()+$6*interval '1 millisecond'
    WHERE bot_id=$1 AND update_id=$2 AND attempts=$3 AND status='processing'`,
  [row.bot_id, row.update_id, row.attempts, row.attempts >= 8 ? 'failed' : 'pending', safeCode(error), retryMs(row.attempts, error)]);
}
export function claimNotification(db, botId, lease) {
  return transaction(db, async tx => {
    const { rows: [row] } = await tx.query(`SELECT * FROM notifications WHERE bot_id=$1 AND status='pending'
      AND (next_attempt_at IS NULL OR next_attempt_at<=clock_timestamp()) ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`, [botId]);
    if (!row) return null;
    return (await tx.query(`UPDATE notifications SET status='sending',attempts=attempts+1,
      locked_until=clock_timestamp()+make_interval(secs=>$3) WHERE bot_id=$1 AND id=$2 RETURNING *`, [botId, row.id, lease])).rows[0];
  });
}
export async function finishNotification(db, row, messageId) {
  await db.query(`UPDATE notifications SET status='sent',sent_at=clock_timestamp(),telegram_message_id=$4,locked_until=NULL,last_error=NULL
    WHERE bot_id=$1 AND id=$2 AND attempts=$3 AND status='sending'`, [row.bot_id, row.id, row.attempts, messageId]);
}
export async function failNotification(db, row, error) {
  await db.query(`UPDATE notifications SET status=$4,locked_until=NULL,last_error=$5,next_attempt_at=clock_timestamp()+$6*interval '1 millisecond'
    WHERE bot_id=$1 AND id=$2 AND attempts=$3 AND status='sending'`,
  [row.bot_id, row.id, row.attempts, error.permanent ? 'failed' : 'pending', safeCode(error), retryMs(row.attempts, error)]);
}
