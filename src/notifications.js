import { claimNotification, failNotification, finishNotification } from './queues.js';
import { logger, safeCode } from './logger.js';
import { retryMs } from './telegram.js';

export function replyMessage(row) {
  const p = row.payload;
  if (p?.v !== 1 || p.type !== 'client_reply' || typeof p.text !== 'string' || !p.text || [...p.text].length > 4096 || Number(row.recipient_chat_id) <= 0) {
    throw Object.assign(new Error('Некорректное уведомление'), { code: 'INVALID_PAYLOAD', permanent: true });
  }
  return { text: p.text, ...(p.reply_markup ? { reply_markup: p.reply_markup } : {}) };
}
export async function sendNext({ db, botId, api, settings }) {
  const { rows: [{ wait }] } = await db.query(`SELECT ceil(extract(epoch FROM(max(next_attempt_at)-clock_timestamp()))*1000) AS wait
    FROM notifications WHERE bot_id=$1 AND status='pending' AND last_error='TELEGRAM_429' AND next_attempt_at>clock_timestamp()`, [botId]);
  if (Number(wait) > 0) return Number(wait);
  const row = await claimNotification(db, botId, settings.leaseSeconds);
  if (!row) return settings.workerInterval;
  return logger.profile('outbox_send', async () => {
    try {
      const sent = await api.call('sendMessage', { chat_id: row.recipient_chat_id, ...replyMessage(row) });
      await finishNotification(db, row, sent.message_id);
      logger.debug('outbox_send', { outcome: 'sent', attempt: row.attempts });
    } catch (error) {
      await failNotification(db, row, error);
      logger.warn('outbox_send', { outcome: error.permanent ? 'failed' : 'retry', code: safeCode(error), attempt: row.attempts });
      if (error.code === 409) throw error;
      if (error.code === 429) return retryMs(row.attempts, error);
    }
    return settings.notificationInterval;
  });
}
