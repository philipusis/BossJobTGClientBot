import { localSettings, verifyWindows } from './local-db.js';
import { createDatabase } from '../src/db.js';
import { createLogger, setLogger, safeCode } from '../src/logger.js';
import { run } from '../src/app.js';
import { sleep } from '../src/telegram.js';

setLogger(createLogger('silent'));
try {
  const schema = process.env.TEST_CLIENT_SCHEMA;
  if (!/^client_test_[0-9a-f]{16}$/.test(schema || '')) throw new Error('Invalid test schema');
  const settings = { ...localSettings(), adminBotId: '800000002', executorBotId: '800000004', recipient: '800000003', workerInterval: 10, draftTtl: 1800000 };
  const db = createDatabase({ ...settings.db, options: `-c search_path=${schema},pg_catalog` });
  await verifyWindows(db);
  const stop = new AbortController(); process.on('SIGTERM', () => stop.abort()); process.on('SIGINT', () => stop.abort());
  let batch = false;
  const api = { async call(method, params, signal) {
    if (method === 'getMe') return { id: 800000001, is_bot: true };
    if (method === 'getUpdates') {
      if (!batch) {
        batch = true; process.send?.('batch');
        // Simulate the response already being received while shutdown arrives.
        await sleep(100);
        return [{ update_id: 10, message: { from: { id: 7 }, chat: { id: 7, type: 'private' }, text: '/start' } }];
      }
      await sleep(30000, signal); return [];
    }
    return method === 'sendMessage' ? { message_id: 1 } : true;
  } };
  await run({ db, api, settings, signal: stop.signal });
} catch (error) { console.error(safeCode(error)); process.exitCode = 1; }
