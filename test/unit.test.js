import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, loadLocalEnv } from '../src/config.js';
import { profileName, accountUsername, context, sanitizeUpdate } from '../src/input.js';
import { createLogger, safeCode, setLogger } from '../src/logger.js';
import { Poller } from '../src/polling.js';
import { Telegram, TelegramError, retryMs } from '../src/telegram.js';
import { replyMessage } from '../src/notifications.js';
import * as view from '../src/views.js';

setLogger(createLogger('silent'));
const env = { CLIENT_BOT_TOKEN: '123:fake', DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/jobstgbot', ADMIN_BOT_TELEGRAM_ID: '500', EXECUTOR_BOT_TELEGRAM_ID: '700' };
test('configuration: mandatory names, Node platform IDs ignored, fallback, limits', () => {
  assert.throws(() => config({}), /DATABASE_URL.*CLIENT_BOT_TOKEN.*ADMIN_BOT_TELEGRAM_ID/);
  assert.equal(config({ ...env, CLIENT_BOT_TOKEN: '', BOT_TOKEN: '321:fallback' }).token, '321:fallback');
  assert.equal(config({ ...env, BOT_ID: 'untrusted', USER_ID: 'untrusted' }).adminBotId, '500');
  assert.equal(config(env).executorBotId, '700');
  for (const id of ['', '-1', 'invalid', '500', '9007199254740992']) assert.throws(() => config({ ...env, EXECUTOR_BOT_TELEGRAM_ID: id }), /EXECUTOR_BOT_TELEGRAM_ID/);
  assert.equal(config(env).limits[0].seconds, 300);
  assert.deepEqual(config(env).limits.map(l => l.limit), [1, 3, 5, 30]);
  for (const [key, value] of Object.entries({ ADMIN_BOT_TELEGRAM_ID: '-1', LOG_LEVEL: 'secret', DB_POOL_MAX: '2', POLL_TIMEOUT_SECONDS: '10', TELEGRAM_HTTP_TIMEOUT_MS: '30000', REQUEST_GLOBAL_SHORT_LIMIT: '0' })) {
    assert.throws(() => config({ ...env, [key]: value }));
  }
});
test('configuration: URL-only, encoded credentials, TLS verifies by default', () => {
  assert.deepEqual(config(env).db.ssl, { rejectUnauthorized: true });
  assert.equal(config({ ...env, DATABASE_SSL_MODE: 'disable' }).db.ssl, false);
  assert.throws(() => config({ ...env, DATABASE_SSL_MODE: 'require' }));
  for (const url of ['sqlite:///tmp/a', 'postgres://u:p@localhost/db', 'postgres://u@localhost:5432/db', env.DATABASE_URL + '?sslmode=disable', env.DATABASE_URL + '?options=x', env.DATABASE_URL + '#pass', 'postgres://u:%zz@localhost:5432/db']) {
    assert.throws(() => config({ ...env, DATABASE_URL: url }));
  }
  assert.ok(config({ ...env, DATABASE_URL: 'postgresql://a%40b:p%23%25%40@localhost:5432/jobstgbot' }));
  assert.throws(() => config({ PGHOST: 'localhost', PGUSER: 'user', PGPASSWORD: 'pass' }), /DATABASE_URL/);
  assert.throws(() => config({ ...env, DATABASE_CA_FILE: '/definitely/missing' }), /DATABASE_CA_FILE/);
});
test('only own .env; environment including empty value wins; no .env supported', () => {
  const dir = mkdtempSync(join(tmpdir(), 'client-env-'));
  try {
    writeFileSync(join(dir, '.env'), 'LOG_LEVEL=debug\nCLIENT_BOT_TOKEN="123:secret"\n');
    const values = loadLocalEnv({ LOG_LEVEL: '', CLIENT_BOT_TOKEN: '123:env' }, join(dir, '.env'));
    assert.equal(values.LOG_LEVEL, ''); assert.equal(values.CLIENT_BOT_TOKEN, '123:env');
    assert.deepEqual(loadLocalEnv({ ...env }, join(dir, 'missing')), env);
    assert.equal(config(loadLocalEnv({ ...env }, join(dir, 'missing'))).token, env.CLIENT_BOT_TOKEN);
  } finally { rmSync(dir, { recursive: true }); }
});
test('client identity comes from the Telegram profile', () => {
  assert.equal(profileName({ first_name: ' Анна', last_name: 'Иванова  ' }), 'Анна Иванова');
  assert.equal(profileName({ username: 'Client_test' }), 'Client_test');
  assert.equal(profileName({}), 'Клиент');
  assert.equal([...profileName({ first_name: '🔧'.repeat(250) })].length, 200);
  assert.equal(accountUsername('bad/path'), null);
});
test('private chat and input allowlist', () => {
  const u = { update_id: 1, message: { from: { id: 1, first_name: 'Анна' }, chat: { id: 1, type: 'private' }, text: 'name', reply_to_message: { text: 'secret' } } };
  assert.ok(context(u));
  assert.equal(context({ message: { ...u.message, chat: { id: 1, type: 'group' } } }), null);
  assert.equal(context({ message: { ...u.message, chat: { id: 2, type: 'private' } } }), null);
  assert.equal(context({ callback_query: { from: { id: 1 }, data: 'menu' } }), null);
  assert.equal(sanitizeUpdate(u).message.from.first_name, 'Анна');
  assert.ok(!JSON.stringify(sanitizeUpdate(u)).includes('secret'));
});
test('polling persists commit before offset, empty/error/restart and shutdown batch', async () => {
  const calls = [], stop = new AbortController(); let batch = [{ update_id: 4 }, { update_id: 8 }], fail = true;
  const options = { botId: '1', leader: { check() {} }, api: { async call(method, params) { calls.push(params); return batch; } },
    persist: async () => { if (fail) throw new Error('db failure'); stop.abort(); } };
  const poller = new Poller(options);
  await assert.rejects(poller.step(stop.signal)); assert.equal(poller.offset, undefined);
  fail = false; await poller.step(stop.signal); assert.equal(poller.offset, 9); assert.ok(stop.signal.aborted);
  batch = []; await poller.step(); assert.equal(poller.offset, 9);
  const restarted = new Poller(options); await restarted.step();
  assert.ok(!Object.hasOwn(calls.at(-1), 'offset'));
  assert.deepEqual(calls[0], { timeout: 30, allowed_updates: ['message', 'callback_query'] });
});
test('409 stops polling; retry_after and HTTP error privacy', async () => {
  const poller = new Poller({ leader: { check() {} }, api: { async call() { throw new TelegramError(409); } } });
  await assert.rejects(poller.run(new AbortController().signal), e => e.code === 409);
  assert.equal(retryMs(1, new TelegramError(429, 120)), 120000);
  const api = new Telegram('123:secret', 40000, async () => ({ status: 429, json: async () => ({ ok: false, description: 'secret', error_code: 429, parameters: { retry_after: 12 } }) }));
  await assert.rejects(api.call('getMe'), e => e.retryAfter === 12 && !e.message.includes('secret'));
  assert.ok(new TelegramError(403).permanent); assert.ok(!new TelegramError(500).permanent);
});
test('safe logs exclude values, free-form codes, stacks and IDs at every level', async () => {
  let output = '';
  const log = createLogger('debug', line => { output += line; });
  log.info('ready', { queries: 2, token: 'SECRET', text: 'SECRET', userId: 'SECRET', code: 'SECRET', method: 'SECRET' });
  log.warn('retry', { code: '23505', attempt: 1, error: new Error('SECRET') });
  log.info('SECRET', { queries: 2 });
  await log.profile('db_query', async () => {});
  assert.ok(!output.includes('SECRET')); assert.ok(output.includes('23505')); assert.ok(output.includes('duration_ms'));
  assert.equal(safeCode({ code: 'password=secret' }), 'OPERATION_FAILED');
  for (const level of ['debug', 'info', 'warn', 'error', 'silent']) {
    const lines = []; const l = createLogger(level, line => lines.push(JSON.parse(line)));
    for (const severity of ['debug', 'info', 'warn', 'error']) l[severity]('starting');
    assert.equal(lines.length, { debug: 4, info: 3, warn: 2, error: 1, silent: 0 }[level]);
  }
});
test('confirmation uses the same direct chat invitation for every name', () => {
  for (const name of ['Анна', 'Илья', 'Саша']) {
    const message = view.success({ executor_id: 1, executor_name: name, executor_username: 'worker_test' });
    assert.equal(message.text, `Ваш запрос принят. В ближайшее время с вами свяжется ${name}, или вы можете написать в чат прямо сейчас.`);
    assert.deepEqual(message.reply_markup.inline_keyboard[0], [{ text: 'Написать исполнителю', url: 'https://t.me/worker_test' }]);
    assert.deepEqual(replyMessage({ recipient_chat_id: 1, payload: { v: 1, type: 'client_reply', ...message } }), message);
  }
  for (const username of [null, 'bad/path']) {
    const message = view.success({ executor_id: 1, executor_name: 'Анна', executor_username: username, client_username: 'Client_test' });
    assert.equal(message.text, 'Ваш запрос принят. В ближайшее время с вами свяжется Анна.');
    assert.deepEqual(message.reply_markup.inline_keyboard, [[view.newRequest()]]);
  }
  assert.equal(view.success({ executor_id: null }).text, 'Ваш запрос принят. Исполнитель пока не назначен.');
  assert.throws(() => replyMessage({ recipient_chat_id: 1, payload: { v: 1, type: 'request_created' } }));
});
test('runtime resources are local and SQL includes all canonical tables', () => {
  const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  assert.equal((sql.match(/CREATE TABLE/g) || []).length, 8);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.equal(pkg.dependencies.pg, '8.16.3'); assert.equal(pkg.engines.node, '>=22.0.0 <23');
  assert.ok(Object.values(pkg.dependencies).every(v => !/file:|link:|workspace:/.test(v)));
});

test('historical request card preserves contacts and comment within the Telegram limit', () => {
  const r = { id: '7654321', executor_id: 45, created_at: '2026-12-11T12:00:00Z', title: 'Р'.repeat(200),
    client_name: 'К'.repeat(200), client_username: 'A'.repeat(32), client_phone: '+79991234567',
    client_email: 'x'.repeat(64) + '@' + 'a'.repeat(63) + '.' + 'b'.repeat(63) + '.' + 'c'.repeat(61),
    client_comment: '🛠'.repeat(3000) };
  const card = view.requestCard(r);
  assert.ok([...card.text].length <= 4096);
  assert.doesNotMatch(card.text, /7654321|№|Имя:|Исполнитель/);
  assert.match(card.text, /Клиент:/);
  for (const field of ['client_username', 'client_phone', 'client_email', 'client_comment']) assert.ok(card.text.includes(r[field]));
  assert.doesNotMatch(view.requestCard({ ...r, client_comment: null }).text, /Комментарий/);
});

test('request limits switch defaults on, accepts only true/false and respects environment priority', () => {
  assert.equal(config(env).limitsEnabled, true);
  assert.equal(config({ ...env, REQUEST_LIMITS_ENABLED: 'true' }).limitsEnabled, true);
  assert.equal(config({ ...env, REQUEST_LIMITS_ENABLED: 'false' }).limitsEnabled, false);
  for (const value of ['', '0', '1', 'FALSE', 'off', 'secret-invalid-value']) {
    assert.throws(() => config({ ...env, REQUEST_LIMITS_ENABLED: value }), error =>
      error.message === 'REQUEST_LIMITS_ENABLED: true или false');
  }
  assert.throws(() => config({ ...env, REQUEST_LIMITS_ENABLED: 'false', REQUEST_PERSONAL_LIMIT: '0' }), /REQUEST_PERSONAL_LIMIT/);
  const dir = mkdtempSync(join(tmpdir(), 'client-limits-'));
  try {
    const path = join(dir, '.env');
    writeFileSync(path, 'REQUEST_LIMITS_ENABLED=false\n');
    assert.equal(config(loadLocalEnv({ ...env }, path)).limitsEnabled, false);
    assert.equal(config(loadLocalEnv({ ...env, REQUEST_LIMITS_ENABLED: 'true' }, path)).limitsEnabled, true);
    assert.equal(config(loadLocalEnv({ ...env, REQUEST_LIMITS_ENABLED: 'false' }, join(dir, 'absent'))).limitsEnabled, false);
  } finally { rmSync(dir, { recursive: true }); }
});
