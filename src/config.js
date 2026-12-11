import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

export class ConfigError extends Error {}
export function loadLocalEnv(env = process.env, path = new URL('../.env', import.meta.url)) {
  try {
    for (const [key, value] of Object.entries(parseEnv(readFileSync(path, 'utf8')))) {
      if (env[key] === undefined) env[key] = value;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw new ConfigError('Не удалось прочитать собственный .env');
  }
  return env;
}
export function config(env = process.env, { databaseOnly = false } = {}) {
  const token = env.CLIENT_BOT_TOKEN || env.BOT_TOKEN;
  const required = { DATABASE_URL: env.DATABASE_URL };
  if (!databaseOnly) Object.assign(required, { CLIENT_BOT_TOKEN: token,
    ADMIN_BOT_TELEGRAM_ID: env.ADMIN_BOT_TELEGRAM_ID,
    EXECUTOR_BOT_TELEGRAM_ID: env.EXECUTOR_BOT_TELEGRAM_ID });
  const missing = Object.keys(required).filter(key => !required[key]?.trim());
  if (missing.length) throw new ConfigError(`Заполните обязательные настройки: ${missing.join(', ')}`);
  let url;
  try {
    url = new URL(env.DATABASE_URL);
    for (const part of [url.username, url.password, url.pathname]) decodeURIComponent(part);
  } catch { throw new ConfigError('Некорректный DATABASE_URL или URL-кодирование'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.port ||
      !url.username || !url.password || url.pathname.length < 2 || url.hash) {
    throw new ConfigError('DATABASE_URL: нужны PostgreSQL URL, логин, пароль, host, port и имя БД');
  }
  if (url.search) throw new ConfigError('Параметры URL, включая ssl*, запрещены. Используйте DATABASE_SSL_MODE и DATABASE_CA_FILE');
  if (!databaseOnly) {
    if (!/^\d+:[\w-]+$/.test(token)) throw new ConfigError('Некорректный CLIENT_BOT_TOKEN');
    for (const key of ['ADMIN_BOT_TELEGRAM_ID', 'EXECUTOR_BOT_TELEGRAM_ID']) {
      if (!/^[1-9]\d{0,15}$/.test(env[key]) || !Number.isSafeInteger(Number(env[key]))) throw new ConfigError(`Некорректный ${key}`);
    }
    if (env.EXECUTOR_BOT_TELEGRAM_ID === env.ADMIN_BOT_TELEGRAM_ID) throw new ConfigError('EXECUTOR_BOT_TELEGRAM_ID должен отличаться от ADMIN_BOT_TELEGRAM_ID');
  }
  const number = (key, fallback, min, max) => {
    const n = Number(env[key] || fallback);
    if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`Некорректный ${key}`);
    return n;
  };
  const mode = env.DATABASE_SSL_MODE || 'verify-full';
  if (!['disable', 'verify-full'].includes(mode)) throw new ConfigError('DATABASE_SSL_MODE: verify-full или disable');
  const ssl = mode === 'verify-full' ? { rejectUnauthorized: true } : false;
  if (env.DATABASE_CA_FILE && ssl) {
    try { ssl.ca = readFileSync(env.DATABASE_CA_FILE, 'utf8'); }
    catch { throw new ConfigError('Не удалось прочитать DATABASE_CA_FILE'); }
  }
  const logLevel = env.LOG_LEVEL || 'info';
  if (!['debug', 'info', 'warn', 'error', 'silent'].includes(logLevel)) throw new ConfigError('Некорректный LOG_LEVEL');
  const limitsEnabled = env.REQUEST_LIMITS_ENABLED ?? 'true';
  if (!['true', 'false'].includes(limitsEnabled)) throw new ConfigError('REQUEST_LIMITS_ENABLED: true или false');
  return {
    token, adminBotId: env.ADMIN_BOT_TELEGRAM_ID,
    executorBotId: env.EXECUTOR_BOT_TELEGRAM_ID, logLevel,
    pollTimeout: number('POLL_TIMEOUT_SECONDS', 30, 30, 30),
    httpTimeout: number('TELEGRAM_HTTP_TIMEOUT_MS', 40000, 35000, 60000),
    workerInterval: number('WORKER_INTERVAL_MS', 500, 10, 10000),
    leaseSeconds: number('QUEUE_LEASE_SECONDS', 120, 90, 600),
    notificationInterval: number('NOTIFICATION_INTERVAL_MS', 1100, 1000, 10000),
    draftTtl: number('DRAFT_TTL_SECONDS', 1800, 60, 86400) * 1000,
    limitsEnabled: limitsEnabled === 'true',
    limits: [
      { kind: 'cooldown', personal: true, limit: 1, seconds: number('REQUEST_COOLDOWN_SECONDS', 300, 1, 86400) },
      { kind: 'personal', personal: true, limit: number('REQUEST_PERSONAL_LIMIT', 3, 1, 10000), seconds: number('REQUEST_PERSONAL_WINDOW_SECONDS', 86400, 1, 604800) },
      { kind: 'global_short', personal: false, limit: number('REQUEST_GLOBAL_SHORT_LIMIT', 5, 1, 10000), seconds: number('REQUEST_GLOBAL_SHORT_WINDOW_SECONDS', 60, 1, 86400) },
      { kind: 'global_long', personal: false, limit: number('REQUEST_GLOBAL_LONG_LIMIT', 30, 1, 100000), seconds: number('REQUEST_GLOBAL_LONG_WINDOW_SECONDS', 3600, 1, 604800) }
    ],
    db: { connectionString: env.DATABASE_URL, ssl,
      max: number('DB_POOL_MAX', 5, 3, 20), connectionTimeoutMillis: number('DB_CONNECT_TIMEOUT_MS', 5000, 1000, 30000),
      statement_timeout: number('DB_STATEMENT_TIMEOUT_MS', 10000, 1000, 30000),
      idle_in_transaction_session_timeout: 30000, keepAlive: true, keepAliveInitialDelayMillis: 10000,
      application_name: 'jobstgbot-client' }
  };
}
