import { performance } from 'node:perf_hooks';

const levels = { debug: 10, info: 20, warn: 30, error: 40, silent: Infinity };
const events = new Set(('starting ready stopping stopped fatal schema_initializing schema_initialized schema_migrating schema_migrated ' +
  'db_connect db_query db_transaction telegram_request poll_batch poll_retry inbox_batch inbox_process ' +
  'inbox_recovered outbox_recovered outbox_send retry callback_failed request_create request_view limits assignment').split(' '));
const numeric = new Set('duration_ms count attempt retry_ms batch_size queries inserted duplicates'.split(' '));
const knownCodes = new Set('ALREADY_RUNNING LEADERSHIP_LOST SCHEMA_INCOMPLETE INVALID_PAYLOAD OPERATION_FAILED ECONNRESET ECONNREFUSED ETIMEDOUT ENOTFOUND EHOSTUNREACH'.split(' '));
export function safeCode(error) {
  const code = error?.code;
  if (Number.isInteger(code) && code >= 100 && code <= 599) return `TELEGRAM_${code}`;
  return typeof code === 'string' && (knownCodes.has(code) || /^(?:TELEGRAM_[1-5]\d{2}|[0-9]{2}[0-9A-Z]{3}|XX[0-9A-Z]{3})$/.test(code)) ? code : 'OPERATION_FAILED';
}
export function createLogger(level = 'info', output = (line, severity) => (severity >= 30 ? process.stderr : process.stdout).write(line)) {
  if (!Object.hasOwn(levels, level)) throw new Error('Некорректный LOG_LEVEL');
  const log = {};
  for (const [name, severity] of Object.entries(levels)) {
    log[name] = (event, fields = {}) => {
      if (!events.has(event) || severity < levels[level] || name === 'silent') return;
      const record = { time: new Date().toISOString(), level: name, event };
      for (const [key, value] of Object.entries(fields)) {
        if (numeric.has(key) && Number.isFinite(value) && value >= 0) record[key] = Math.round(value * 100) / 100;
        if (key === 'code') record.code = safeCode({ code: value });
        if (key === 'outcome' && ['allowed', 'limited', 'assigned', 'unassigned', 'sent', 'retry', 'failed'].includes(value)) record.outcome = value;
        if (key === 'method' && ['getMe', 'deleteWebhook', 'getUpdates', 'sendMessage', 'answerCallbackQuery'].includes(value)) record.method = value;
      }
      output(JSON.stringify(record) + '\n', severity);
    };
  }
  log.profile = async (event, work, fields = {}) => {
    const start = performance.now();
    try { return await work(); }
    finally { log.debug(event, { ...fields, duration_ms: performance.now() - start }); }
  };
  return log;
}
export let logger = createLogger();
export const setLogger = value => { logger = value; };
