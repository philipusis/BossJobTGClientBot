import { performance } from 'node:perf_hooks';
import { acquireLeadership } from './db.js';
import { ensureSchema } from './schema.js';
import { Handlers } from './handlers.js';
import { Poller } from './polling.js';
import { recover, claimUpdate, processUpdate, failUpdate } from './queues.js';
import { sendNext } from './notifications.js';
import { sleep, retryMs } from './telegram.js';
import { logger, safeCode } from './logger.js';

export async function run({ db, api, settings, signal, onReady = () => {} }) {
  const started = performance.now(), initial = db.metrics.queries, stop = new AbortController();
  let leader, fatal;
  const halt = () => { if (!stop.signal.aborted) { logger.info('stopping'); stop.abort(); } };
  const crash = error => { fatal ||= error; halt(); };
  const lost = () => crash(Object.assign(new Error('Потеря соединения блокировки'), { code: 'LEADERSHIP_LOST' }));
  db.pool.on('error', lost);
  if (signal?.aborted) halt(); else signal?.addEventListener('abort', halt, { once: true });
  const startupCall = async (method, params = {}) => {
    let attempt = 0;
    while (!stop.signal.aborted) {
      try { return await api.call(method, params, stop.signal); }
      catch (error) {
        if (error.permanent || error.code === 409) throw error;
        const delay = retryMs(++attempt, error);
        logger.warn('retry', { code: safeCode(error), attempt, retry_ms: delay });
        await sleep(delay, stop.signal);
      }
    }
  };
  logger.info('starting');
  try {
    if (stop.signal.aborted) { if (fatal) throw fatal; return; }
    await ensureSchema(db);
    const me = await startupCall('getMe');
    if (stop.signal.aborted) { if (fatal) throw fatal; return; }
    if (!me?.is_bot || !Number.isSafeInteger(me.id) || me.id <= 0 ||
        [settings.adminBotId, settings.executorBotId].some(id => String(me.id) === String(id))) {
      throw Object.assign(new Error('Нужен собственный клиентский токен'), { code: 'INVALID_PAYLOAD' });
    }
    const botId = String(me.id);
    leader = await acquireLeadership(db, botId, lost);
    await startupCall('deleteWebhook', { drop_pending_updates: false });
    if (stop.signal.aborted) { if (fatal) throw fatal; return; }
    const handlers = new Handlers({ botId, settings });
    const poller = new Poller({ db, botId, api, leader });
    const worker = async () => {
      while (!stop.signal.aborted) {
        let row;
        try {
          leader.check();
          await recover(db, botId);
          row = await claimUpdate(db, botId, settings.leaseSeconds);
          if (row) {
            if (row.payload.callback_query) {
              try { await api.call('answerCallbackQuery', { callback_query_id: row.payload.callback_query.id }); }
              catch (error) {
                if (error.code === 409) throw error;
                logger.warn('callback_failed', { code: safeCode(error) });
              }
            }
            leader.check();
            await logger.profile('inbox_process', () => processUpdate(db, row, (tx, update) => handlers.handle(tx, update)));
          }
        } catch (error) {
          if (error.code === 409 || error.code === 'LEADERSHIP_LOST') throw error;
          if (row) await failUpdate(db, row, error);
          logger.warn('retry', { code: safeCode(error), attempt: row?.attempts });
        }
        await sleep(settings.workerInterval, stop.signal);
      }
    };
    const sender = async () => {
      while (!stop.signal.aborted) {
        let delay = settings.workerInterval;
        try { leader.check(); delay = await sendNext({ db, botId, api, settings }); }
        catch (error) {
          if (error.code === 409 || error.code === 'LEADERSHIP_LOST') throw error;
          logger.warn('retry', { code: safeCode(error) }); delay = 1000;
        }
        await sleep(delay, stop.signal);
      }
    };
    const ready = { queries: db.metrics.queries - initial, duration_ms: performance.now() - started };
    logger.info('ready', ready); onReady(ready);
    await Promise.all([() => poller.run(stop.signal), worker, sender].map(work => work().catch(crash)));
  } catch (error) { if (!stop.signal.aborted || fatal) fatal ||= error; }
  finally {
    halt(); signal?.removeEventListener('abort', halt);
    leader?.close(); await db.end(); logger.info('stopped');
  }
  if (fatal) throw fatal;
}
