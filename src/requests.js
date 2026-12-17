import { clientName, validatedContacts, clientComment, UserError, uuidPattern } from './input.js';
import { logger } from './logger.js';

// Shared by every producer of requests, distinct from initialization,
// executor registration and the one-bigint session lock namespace.
export const REQUEST_LOCK = [1247035972, 0];
export async function previousRequest(tx, key, userId) {
  if (!uuidPattern.test(key || '')) throw new UserError('Кнопка устарела. Начните создание запроса заново.');
  const { rows: [request] } = await tx.query('SELECT * FROM requests WHERE submission_key=$1', [key]);
  if (request && String(request.client_telegram_user_id) !== String(userId)) throw new UserError('Кнопка недоступна. Начните создание запроса заново.');
  return request;
}
async function adminEvent(tx, settings, recipients, event, payload, requestId = null) {
  await tx.query(`INSERT INTO notifications(bot_id,recipient_chat_id,event_key,request_id,payload)
    SELECT $1::bigint,recipient,$1::text||':'||recipient::text||':'||$3::text,$4::bigint,$5::jsonb
    FROM unnest($2::bigint[]) AS recipient ON CONFLICT(event_key) DO NOTHING`,
  [settings.adminBotId, recipients, event, requestId, payload]);
}
export async function checkLimits(tx, userId, limits, at) {
  // OFFSET limit-1 selects the timestamp at which a saturated sliding window
  // gains a slot, even if an operator has lowered the configured limit.
  const { rows } = await tx.query(`SELECT rule.kind,rule.personal,rule."limit",rule.seconds,anchor.id,
    (anchor.created_at+make_interval(secs=>rule.seconds))::text AS retry_at
    FROM jsonb_to_recordset($1::jsonb) AS rule(kind text,personal boolean,"limit" integer,seconds integer)
    CROSS JOIN LATERAL (SELECT id,created_at FROM requests
      WHERE (NOT rule.personal OR client_telegram_user_id=$2)
      AND created_at>$3::timestamptz-make_interval(secs=>rule.seconds) AND created_at<=$3::timestamptz
      ORDER BY created_at DESC,id DESC OFFSET (rule."limit"-1) LIMIT 1) anchor`, [JSON.stringify(limits), userId, at]);
  logger.debug('limits', { outcome: rows.length ? 'limited' : 'allowed', count: rows.length });
  return rows;
}
export async function chooseExecutor(tx, serviceId) {
  // Admin writes lock executors before services. Keep that order, including
  // when multiple candidates are present; do not hold a service while waiting
  // for another executor. Re-read eligibility in a fresh READ COMMITTED query.
  const { rows: candidates } = await tx.query(`SELECT e.id FROM executors e WHERE e.active AND e.telegram_user_id IS NOT NULL
    AND EXISTS(SELECT FROM executor_services es WHERE es.executor_id=e.id AND es.service_id=$1)
    ORDER BY e.id FOR SHARE OF e`, [serviceId]);
  const { rows: [service] } = await tx.query('SELECT id FROM services WHERE id=$1 AND active FOR SHARE', [serviceId]);
  if (!service) throw new UserError('Этот вид работ больше недоступен. Выберите другой в каталоге.');
  const { rows: eligible } = await tx.query(`SELECT es.executor_id AS id FROM executor_services es
    JOIN executors e ON e.id=es.executor_id WHERE es.service_id=$1 AND e.active AND e.id=ANY($2::bigint[])
    ORDER BY es.executor_id FOR SHARE OF es`, [serviceId, candidates.map(e => e.id)]);
  const { rows: [last] } = await tx.query(`SELECT executor_id FROM requests WHERE executor_id IS NOT NULL
    ORDER BY created_at DESC,id DESC LIMIT 1`);
  const chosen = eligible.find(e => !last || BigInt(e.id) > BigInt(last.executor_id)) || eligible[0];
  logger.debug('assignment', { outcome: chosen ? 'assigned' : 'unassigned', count: eligible.length });
  return chosen?.id || null;
}
// Must be called inside transaction() / inbox transaction. No side effects in
// memory: request, admin event, reply and processed either all commit or roll back.
export function createRequest(tx, user, draft, settings) {
  return logger.profile('request_create', async () => {
    await tx.query('SELECT pg_advisory_xact_lock($1::integer,$2::integer)', REQUEST_LOCK);
    const existing = await previousRequest(tx, draft.submissionKey, user.id);
    if (existing) return { request: existing, repeated: true };
    const name = clientName(draft.name);
    const savedContacts = validatedContacts(draft.contacts);
    const comment = clientComment(draft.comment);
    if (savedContacts.username && savedContacts.username !== user.username) throw new UserError('Ваш username изменился. Обновите Telegram-контакт или удалите его перед сохранением.');
    // Snapshot subscribers under row locks; toggles serialize with this transaction.
    // No subscribers is valid and must not prevent a client from submitting.
    const { rows: subscribers } = await tx.query(`SELECT telegram_user_id FROM admins
      WHERE active AND notify_new_requests ORDER BY id FOR SHARE`);
    const recipients = subscribers.map(admin => admin.telegram_user_id);
    const executorId = await chooseExecutor(tx, draft.serviceId);
    // PostgreSQL time AFTER lock waits, retaining microseconds as text.
    const { rows: [{ at }] } = await tx.query('SELECT clock_timestamp()::text AS at');
    const limits = settings.limitsEnabled === false ? [] : await checkLimits(tx, user.id, settings.limits, at);
    if (limits.length) {
      for (const limit of limits.filter(l => !l.personal)) {
        await adminEvent(tx, settings, recipients, `global-limit:${limit.seconds}:${limit.limit}:${limit.id}`,
          { v: 1, type: 'global_limit', limit: limit.limit, window_seconds: limit.seconds });
      }
      return { limited: true, retryAt: new Date(Math.max(...limits.map(l => new Date(l.retry_at).getTime()))), reasons: limits.map(l => l.kind) };
    }
    const { rows: [request] } = await tx.query(`INSERT INTO requests
      (submission_key,created_at,service_id,client_telegram_user_id,client_name,client_username,client_phone,client_email,executor_id,client_comment)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [draft.submissionKey, at, draft.serviceId, user.id, name,
      savedContacts.username || null, savedContacts.phone || null, savedContacts.email || null, executorId, comment]);
    await adminEvent(tx, settings, recipients, `request-created:${request.id}`, { v: 1, type: 'request_created' }, request.id);
    if (executorId) {
      // chooseExecutor holds this executor FOR SHARE until commit. Both
      // public events belong to the same transaction as the new request.
      await tx.query(`INSERT INTO notifications(bot_id,recipient_chat_id,event_key,request_id,executor_id,payload)
        SELECT $1::bigint,e.telegram_user_id,
          $1::text||':'||e.telegram_user_id::text||':request-assigned:'||$2::text||':'||e.id::text,
          $2::bigint,e.id,'{"v":1,"type":"request_assigned"}'::jsonb
        FROM executors e WHERE e.id=$3
        ON CONFLICT(event_key) DO NOTHING`, [settings.executorBotId, request.id, executorId]);
    }
    return { request, repeated: false };
  });
}
export function ownRequest(tx, id, userId) {
  return logger.profile('request_view', async () => {
    const { rows: [row] } = await tx.query(`SELECT r.*,s.title FROM requests r JOIN services s ON s.id=r.service_id
      WHERE r.id=$1 AND r.client_telegram_user_id=$2`, [id, userId]);
    if (!row) throw new UserError('Запрос не найден или недоступен. Обновите список своих запросов.');
    return row;
  });
}
