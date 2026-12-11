import { persistBatch } from './queues.js';
import { sleep, retryMs } from './telegram.js';
import { logger, safeCode } from './logger.js';

export class Poller {
  constructor({ db, botId, api, leader, persist = persistBatch }) {
    Object.assign(this, { db, botId, api, leader, persist }); this.offset = undefined;
  }
  async step(signal) {
    this.leader.check();
    const batch = await this.api.call('getUpdates', {
      timeout: 30, allowed_updates: ['message', 'callback_query'],
      ...(this.offset === undefined ? {} : { offset: this.offset })
    }, signal);
    logger.debug('poll_batch', { batch_size: batch.length });
    if (!batch.length) return;
    // Saving a received response deliberately has no shutdown AbortSignal.
    await this.persist(this.db, this.botId, batch);
    this.offset = Math.max(...batch.map(u => u.update_id)) + 1;
  }
  async run(signal) {
    let attempt = 0;
    while (!signal.aborted) {
      try { await this.step(signal); attempt = 0; }
      catch (error) {
        if (signal.aborted) return;
        if (error.code === 409 || error.permanent || error.code === 'LEADERSHIP_LOST') throw error;
        const delay = retryMs(++attempt, error);
        logger.warn('poll_retry', { code: safeCode(error), attempt, retry_ms: delay });
        await sleep(delay, signal);
      }
    }
  }
}
