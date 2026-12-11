import { config, loadLocalEnv, ConfigError } from './src/config.js';
import { createDatabase } from './src/db.js';
import { createLogger, setLogger, logger, safeCode } from './src/logger.js';
import { Telegram } from './src/telegram.js';
import { run } from './src/app.js';
import { SchemaError } from './src/schema.js';

const stop = new AbortController();
const halt = () => stop.abort();
process.on('SIGTERM', halt);
process.on('SIGINT', halt);
try {
  if (process.versions.node.split('.')[0] !== '22') throw new ConfigError('Нужен Node.js 22');
  const settings = config(loadLocalEnv());
  setLogger(createLogger(settings.logLevel));
  await run({ db: createDatabase(settings.db), api: new Telegram(settings.token, settings.httpTimeout), settings, signal: stop.signal });
} catch (error) {
  if (error instanceof ConfigError || error instanceof SchemaError) process.stderr.write(error.message + '\n');
  else logger.error('fatal', { code: safeCode(error) });
  process.exitCode = 1;
} finally {
  process.removeListener('SIGTERM', halt); process.removeListener('SIGINT', halt);
}
