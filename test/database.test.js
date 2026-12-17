import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { localDatabase } from './local-db.js';
import { schemaSnapshot } from './schema-snapshot.js';
import { createDatabase, transaction, acquireLeadership } from '../src/db.js';
import { createRequest, previousRequest, checkLimits, ownRequest } from '../src/requests.js';
import { Handlers } from '../src/handlers.js';
import * as queues from '../src/queues.js';
import { sendNext } from '../src/notifications.js';
import { run } from '../src/app.js';
import { TelegramError, sleep } from '../src/telegram.js';
import { createLogger, setLogger } from '../src/logger.js';

setLogger(createLogger('silent'));
const botId = '800000001', adminBotId = '800000002', recipient = '800000003', executorBotId = '800000004';
const user = { id: 700000001, username: 'Client_test' };
const draft = serviceId => ({ serviceId, submissionKey: randomUUID(), name: 'Тестовый клиент', contacts: { phone: '+79991234567' } });
const settings = f => ({ ...f.settings, token: '800000001:fake', adminBotId, recipient, executorBotId, limitsEnabled: true, draftTtl: 1800000, workerInterval: 10, notificationInterval: 1000 });
async function fixture(t, options) {
  const f = await localDatabase(options); t.after(() => f.close()); return f;
}
async function seed(db, { executors = 0 } = {}) {
  const service = (await db.query("INSERT INTO services(title,description) VALUES('Услуга','Описание') RETURNING id")).rows[0].id;
  await db.query("INSERT INTO admins(telegram_user_id,name,notify_new_requests) VALUES($1,'Администратор',true)", [recipient]);
  const ids = [];
  for (let i = 0; i < executors; i++) {
    const id = (await db.query("INSERT INTO executors(telegram_user_id,name,active) VALUES($1,'Исполнитель',true) RETURNING id", [600000001 + i])).rows[0].id;
    await db.query('INSERT INTO executor_services VALUES($1,$2)', [id, service]); ids.push(id);
  }
  return { service, ids };
}
async function count(db, table) { return Number((await db.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n); }
async function ago(db, seconds) {
  return (await db.query('SELECT (clock_timestamp()-make_interval(secs=>$1))::text AS at', [seconds])).rows[0].at;
}
async function history(db, service, { who = user.id, at, executorId = null } = {}) {
  return (await db.query(`INSERT INTO requests(submission_key,created_at,service_id,client_telegram_user_id,client_name,client_email,executor_id)
    VALUES($1,COALESCE($2::timestamptz,clock_timestamp()),$3,$4,'История','test@example.invalid',$5) RETURNING *`, [randomUUID(), at, service, who, executorId])).rows[0];
}
const submit = (f, d, who = user, s = settings(f)) => transaction(f.db, tx => createRequest(tx, who, d, s));
test('pre-admitted executor becomes eligible after accepting the invitation', async t => {
  const f = await fixture(t);
  const { service, ids: [id] } = await seed(f.db, { executors: 1 });
  await f.db.query('UPDATE executors SET telegram_user_id=NULL WHERE id=$1', [id]);
  assert.equal((await submit(f, draft(service))).request.executor_id, null);
  await f.db.query('UPDATE executors SET telegram_user_id=600000001 WHERE id=$1', [id]);
  assert.equal((await submit(f, draft(service), { id: user.id + 1 })).request.executor_id, id);
});
function dialog(f, { who = user, handlers = new Handlers({ botId, settings: settings(f) }), start = 1 } = {}) {
  let next = start;
  const send = async (input, { callback = false, chatType = 'private', sender = who, beforeCommit } = {}) => {
    const updateId = next++;
    const message = { from: sender, chat: { id: sender.id, type: chatType }, ...(typeof input === 'string' ? { text: input } : input) };
    const payload = callback ? { update_id: updateId, callback_query: { id: 'q' + updateId, from: sender, message: { chat: message.chat }, data: input } } : { update_id: updateId, message };
    await queues.persistBatch(f.db, botId, [payload]);
    const row = await queues.claimUpdate(f.db, botId, 120);
    assert.ok(row, 'inbox must be ready');
    await queues.processUpdate(f.db, row, async (tx, r) => {
      const apply = await handlers.handle(tx, r); if (beforeCommit) await beforeCommit(tx); return apply;
    });
    return (await f.db.query('SELECT payload FROM notifications WHERE bot_id=$1 AND event_key LIKE $2 ORDER BY id', [botId, `${botId}:${sender.id}:client-reply:${updateId}:%`])).rows.map(r => r.payload);
  };
  return { send, handlers, getDraft: () => handlers.drafts.get(`${botId}:${who.id}:${who.id}:request`),
    async reachComment(service) {
      await send(`pick:${service}`, { callback: true });
      await send('Тестовое имя');
      assert.equal(this.getDraft().stage, 'comment');
      return this.getDraft();
    }
  };
}

test('atomic creation, exact admin contract, idempotency before limits and foreign key owner', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = draft(service);
  const first = await submit(f, d);
  assert.equal(first.request.executor_id, null);
  assert.equal(first.request.client_email, null); assert.equal(first.request.client_username, null);
  await f.db.query('UPDATE services SET active=false WHERE id=$1', [service]);
  const second = await submit(f, d);
  assert.equal(second.request.id, first.request.id); assert.ok(second.repeated);
  await assert.rejects(submit(f, d, { id: 999 }), /недоступна/);
  assert.equal(await count(f.db, 'requests'), 1);
  const [event] = (await f.db.query('SELECT * FROM notifications')).rows;
  assert.equal(event.bot_id, adminBotId); assert.equal(event.recipient_chat_id, recipient);
  assert.equal(event.event_key, `${adminBotId}:${recipient}:request-created:${first.request.id}`);
  assert.deepEqual(event.payload, { v: 1, type: 'request_created' });
  assert.equal(event.request_id, first.request.id); assert.equal(event.executor_id, null);
  assert.equal(event.status, 'pending'); assert.equal(event.attempts, 0);
});
test('mandatory notification failure rolls back request; same key succeeds after rollback', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = draft(service);
  await f.db.query("ALTER TABLE notifications ADD CONSTRAINT test_failure CHECK (payload->>'type' <> 'request_created')");
  await assert.rejects(submit(f, d)); assert.equal(await count(f.db, 'requests'), 0);
  assert.equal(await count(f.db, 'notifications'), 0);
  await f.db.query('ALTER TABLE notifications DROP CONSTRAINT test_failure');
  assert.ok((await submit(f, d)).request);
});
test('no active subscribers does not block creation or executor notification', async t => {
  const f = await fixture(t), { service } = await seed(f.db, { executors: 1 });
  await f.db.query('UPDATE admins SET active=false');
  const result = await submit(f, draft(service));
  assert.ok(result.request); assert.equal(await count(f.db, 'requests'), 1);
  const events = (await f.db.query('SELECT payload FROM notifications')).rows;
  assert.deepEqual(events.map(e => e.payload.type), ['request_assigned']);
});
test('concurrent same submission creates one request and one business event', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = draft(service);
  const results = await Promise.all(Array.from({ length: 5 }, () => submit(f, d)));
  assert.equal(new Set(results.map(r => r.request.id)).size, 1);
  assert.equal(await count(f.db, 'requests'), 1); assert.equal(await count(f.db, 'notifications'), 1);
});
test('disabled and deleted service cannot be confirmed; username must still match', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = draft(service);
  await f.db.query('UPDATE services SET active=false'); await assert.rejects(submit(f, d), /недоступен/);
  await f.db.query('DELETE FROM services'); await assert.rejects(submit(f, d), /недоступен/);
  assert.equal(await count(f.db, 'requests'), 0);
  await assert.rejects(submit(f, { ...d, contacts: { username: 'oldname', phone: '+79991234567' } }), /username изменился/);
});
test('all four limits and exact open-left/closed-right microsecond boundaries', async t => {
  const f = await fixture(t), { service } = await seed(f.db), s = settings(f);
  const at = (await f.db.query('SELECT clock_timestamp()::text AS at')).rows[0].at;
  for (const rule of s.limits) {
    await f.db.query('DELETE FROM requests');
    const boundary = (await f.db.query("SELECT ($1::timestamptz-make_interval(secs=>$2))::text AS at", [at, rule.seconds])).rows[0].at;
    for (let i = 0; i < rule.limit; i++) await history(f.db, service, { at: boundary });
    assert.equal((await checkLimits(f.db, user.id, [rule], at)).length, 0, rule.kind + ': left excluded');
    await f.db.query("UPDATE requests SET created_at=created_at+interval '1 microsecond'");
    const blocked = await checkLimits(f.db, user.id, [rule], at);
    assert.equal(blocked.length, 1, rule.kind + ': inside included');
    await f.db.query('UPDATE requests SET created_at=$1', [at]);
    assert.equal((await checkLimits(f.db, user.id, [rule], at)).length, 1, rule.kind + ': now included');
    await f.db.query("UPDATE requests SET created_at=$1::timestamptz+interval '1 microsecond'", [at]);
    assert.equal((await checkLimits(f.db, user.id, [rule], at)).length, 0, rule.kind + ': future excluded');
  }
});
test('cooldown and personal daily limit reject without spending quota', async t => {
  const f = await fixture(t), { service } = await seed(f.db);
  await submit(f, draft(service));
  let result = await submit(f, draft(service)); assert.ok(result.limited); assert.ok(result.reasons.includes('cooldown'));
  await f.db.query("UPDATE requests SET created_at=clock_timestamp()-interval '10 minutes'");
  await history(f.db, service, { at: await ago(f.db, 1800) });
  await history(f.db, service, { at: await ago(f.db, 3600) });
  result = await submit(f, draft(service)); assert.ok(result.limited); assert.ok(result.reasons.includes('personal'));
  assert.equal(await count(f.db, 'requests'), 3); assert.equal(await count(f.db, 'notifications'), 1);
});
test('global limits emit stable deduplicated warnings and never create requests', async t => {
  const f = await fixture(t), { service } = await seed(f.db), s = settings(f);
  for (const rule of s.limits.filter(l => !l.personal)) {
    await f.db.query('DELETE FROM notifications'); await f.db.query('DELETE FROM requests');
    const at = await ago(f.db, rule.kind === 'global_short' ? 1 : 120);
    for (let i = 0; i < rule.limit; i++) await history(f.db, service, { who: 9000000 + i, at });
    for (let i = 0; i < 4; i++) assert.ok((await submit(f, draft(service))).limited);
    assert.equal(await count(f.db, 'requests'), rule.limit);
    const events = (await f.db.query('SELECT * FROM notifications')).rows;
    assert.equal(events.length, 1); assert.equal(events[0].bot_id, adminBotId);
    assert.deepEqual(events[0].payload, { v: 1, type: 'global_limit', limit: rule.limit, window_seconds: rule.seconds });
    assert.equal(events[0].request_id, null);
  }
});
test('concurrent distinct submissions compete for last global and personal quota', async t => {
  const f = await fixture(t), { service } = await seed(f.db), s = settings(f);
  for (let i = 0; i < 4; i++) await history(f.db, service, { who: 9000 + i });
  const results = await Promise.all([submit(f, draft(service), { id: 1 }, s), submit(f, draft(service), { id: 2 }, s)]);
  assert.equal(results.filter(r => r.request).length, 1); assert.equal(await count(f.db, 'requests'), 5);
  await f.db.query('DELETE FROM notifications'); await f.db.query('DELETE FROM requests');
  for (let i = 0; i < 2; i++) await history(f.db, service, { at: await ago(f.db, 600) });
  const personal = await Promise.all([submit(f, draft(service)), submit(f, draft(service))]);
  assert.equal(personal.filter(r => r.request).length, 1); assert.equal(await count(f.db, 'requests'), 3);
});
test('global ID round robin crosses services, wraps and ignores unassigned history', async t => {
  const f = await fixture(t), { service, ids } = await seed(f.db, { executors: 3 }), s = { ...settings(f), limits: [] };
  const other = (await f.db.query("INSERT INTO services(title) VALUES('Другая') RETURNING id")).rows[0].id;
  await f.db.query('INSERT INTO executor_services VALUES($1,$2),($3,$2)', [ids[0], other, ids[2]]);
  const a = await submit(f, draft(service), user, s); assert.equal(a.request.executor_id, ids[0]);
  const b = await submit(f, draft(service), user, s); assert.equal(b.request.executor_id, ids[1]);
  const c = await submit(f, draft(other), user, s); assert.equal(c.request.executor_id, ids[2]);
  const d = await submit(f, draft(service), user, s); assert.equal(d.request.executor_id, ids[0]);
  await f.db.query('UPDATE executors SET active=false WHERE id=$1', [ids[1]]);
  const e = await submit(f, draft(service), user, s); assert.equal(e.request.executor_id, ids[2]);
  await f.db.query('DELETE FROM executor_services WHERE service_id=$1', [other]);
  assert.equal((await submit(f, draft(other), user, s)).request.executor_id, null);
  assert.equal((await submit(f, draft(service), user, s)).request.executor_id, ids[0]);
  assert.equal((await ownRequest(f.db, b.request.id, user.id)).executor_id, ids[1], 'historical assignment preserved');
});
test('executor disabling and service unlinking serialize against assignment', async t => {
  const f = await fixture(t), { service, ids } = await seed(f.db, { executors: 1 });
  for (const operation of ['disable', 'unlink']) {
    await f.db.query('UPDATE executors SET active=true');
    await f.db.query('INSERT INTO executor_services VALUES($1,$2) ON CONFLICT DO NOTHING', [ids[0], service]);
    const admin = await f.db.connect(); await admin.query('BEGIN');
    await admin.query('SELECT id FROM executors WHERE id=$1 FOR UPDATE', [ids[0]]);
    let finished = false;
    const request = submit(f, draft(service), user, { ...settings(f), limits: [] }).then(r => { finished = true; return r; });
    await sleep(40); assert.equal(finished, false);
    if (operation === 'disable') await admin.query('UPDATE executors SET active=false WHERE id=$1', [ids[0]]);
    else await admin.query('DELETE FROM executor_services WHERE executor_id=$1', [ids[0]]);
    await admin.query('COMMIT'); admin.release();
    assert.equal((await request).request.executor_id, null);
  }
});
test('assignment locks prevent concurrent disable/unlink until commit; old request stays', async t => {
  const f = await fixture(t), { service, ids } = await seed(f.db, { executors: 1 });
  let unlock; const gate = new Promise(resolve => { unlock = resolve; }); let inserted;
  let onInsert;
  const insertedReady = new Promise(resolve => { onInsert = resolve; });
  const creating = transaction(f.db, async tx => { inserted = await createRequest(tx, user, draft(service), settings(f)); onInsert(); await gate; return inserted; });
  await Promise.race([insertedReady, creating]);
  let disabled = false;
  const changing = transaction(f.db, async tx => { await tx.query('UPDATE executors SET active=false WHERE id=$1', [ids[0]]); await tx.query('DELETE FROM executor_services WHERE executor_id=$1', [ids[0]]); disabled = true; });
  await sleep(40); assert.equal(disabled, false); unlock(); await creating; await changing;
  assert.equal((await ownRequest(f.db, inserted.request.id, user.id)).executor_id, ids[0]);
});
test('phone contact ownership and cancellation before submission', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = dialog(f, { who: { id: user.id } });
  await d.send(`pick:${service}`, { callback: true }); await d.send('Имя');
  await d.send(`c:${d.getDraft().revision}:phone`, { callback: true });
  const invalid = await d.send({ contact: { user_id: 999, phone_number: '+79991234567' } });
  assert.match(invalid[0].text, /Чужой/);
  const messages = await d.send({ contact: { user_id: user.id, phone_number: '+79991234567' } });
  assert.equal(messages[0].reply_markup.remove_keyboard, true);
  assert.match(messages.at(-1).text, /комментарий/);
  assert.deepEqual(d.getDraft().contacts, { phone: '+79991234567' });
  await d.send(`d:${d.getDraft().revision}:cancel`, { callback: true });
  assert.equal(await count(f.db, 'requests'), 0);
  assert.equal((await f.db.query('SELECT count(*) AS n FROM notifications WHERE bot_id=$1', [adminBotId])).rows[0].n, '0');
  assert.equal(d.getDraft(), undefined);
});
test('dialog Telegram without username, email validation and single contact', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = dialog(f, { who: { id: user.id } });
  await d.send(`pick:${service}`, { callback: true });
  const [contacts] = await d.send('Имя');
  assert.deepEqual(contacts.reply_markup.inline_keyboard.flat().map(b => b.text), ['Телефон', 'Email', '❌ Отмена']);
  await d.send(`c:${d.getDraft().revision}:email`, { callback: true });
  const messages = await d.send('invalid'); assert.match(messages[0].text, /корректный email/);
  const [comment] = await d.send('client@example.com');
  await d.send(comment.reply_markup.inline_keyboard[0][0].callback_data, { callback: true });
  const r = (await f.db.query('SELECT * FROM requests')).rows[0];
  assert.equal(r.client_email, 'client@example.com'); assert.equal(r.client_username, null); assert.equal(r.client_phone, null);
});
test('commit loss, repeated callback after restart, foreign key protection and own cards', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = dialog(f), p = await d.reachComment(service);
  const save = `save:${p.submissionKey}:${p.revision}`;
  await d.send(save, { callback: true });
  const r = (await f.db.query('SELECT * FROM requests')).rows[0];
  // Simulate user never receiving the outbox response, then process same key
  // from a brand new process with no draft and a different update ID.
  const restarted = dialog(f, { start: 100 });
  let messages = await restarted.send(save, { callback: true }); assert.match(messages[0].text, /Мы получили ваш запрос\. В ближайшее время исполнитель свяжется с вами/); assert.match(messages[0].text, /Клиент: Тестовое имя/);
  messages = await restarted.send(save, { callback: true, sender: { id: 999 } }); assert.match(messages[0].text, /Кнопка недоступна/); assert.ok(!messages[0].text.includes('Тестовое имя'));
  messages = await restarted.send(`request:${r.id}`, { callback: true, sender: { id: 999 } }); assert.ok(!JSON.stringify(messages).includes('Client_test'));
  assert.equal(await count(f.db, 'requests'), 1);
  await f.db.query('UPDATE services SET active=false');
  messages = await restarted.send(`request:${r.id}`, { callback: true }); assert.match(messages[0].text, /Тестовое имя/);
  assert.equal((await f.db.query('SELECT count(*) AS n FROM notifications WHERE bot_id=$1', [adminBotId])).rows[0].n, '1');
});
test('draft expiry/restart, chat isolation, help/start and group callbacks', async t => {
  const f = await fixture(t), { service } = await seed(f.db); let now = Date.now();
  const handlers = new Handlers({ botId, settings: settings(f), now: () => now }), d = dialog(f, { handlers });
  assert.match((await d.send('/help'))[0].text, /Выберите/);
  assert.equal((await d.send('menu', { callback: true, chatType: 'group' })).length, 0);
  const p = await d.reachComment(service); now += settings(f).draftTtl + 1;
  assert.match((await d.send(`save:${p.submissionKey}:${p.revision}`, { callback: true }))[0].text, /устарело/);
  const restarted = dialog(f, { start: 100 });
  assert.match((await restarted.send(`save:${p.submissionKey}:${p.revision}`, { callback: true }))[0].text, /устарело/);
  assert.equal(await count(f.db, 'requests'), 0);
  assert.equal((await d.send('/start'))[0].text, 'Чем мы можем вам помочь?');
});
test('memory changes only after commit; rolled-back confirmation remains retryable', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = dialog(f), p = await d.reachComment(service);
  const save = `save:${p.submissionKey}:${p.revision}`;
  await assert.rejects(d.send(save, { callback: true, beforeCommit: () => { throw new Error('forced rollback'); } }));
  assert.equal(d.getDraft().submissionKey, p.submissionKey); assert.equal(await count(f.db, 'requests'), 0);
  const row = (await f.db.query("SELECT * FROM telegram_updates WHERE status='processing'")).rows[0];
  await queues.processUpdate(f.db, row, (tx, update) => d.handlers.handle(tx, update));
  assert.equal(await count(f.db, 'requests'), 1); assert.equal(d.getDraft(), undefined);
});
test('active catalog, empty and stale pages, descriptions; own request pagination', async t => {
  const f = await fixture(t), d = dialog(f);
  assert.match((await d.send('catalog:0', { callback: true })).at(-1).text, /нет/);
  const { service } = await seed(f.db);
  await f.db.query("INSERT INTO services(title,active) VALUES('Скрытая',false)");
  for (let i = 0; i < 10; i++) await f.db.query("INSERT INTO services(title) VALUES('Работа')");
  const page = (await d.send('catalog:0', { callback: true })).at(-1);
  assert.ok(!JSON.stringify(page).includes('Скрытая')); assert.ok(JSON.stringify(page).includes('Далее'));
  const lastPage = (await d.send('catalog:999', { callback: true })).at(-1);
  assert.equal(lastPage.text, 'Чем мы можем вам помочь?');
  assert.ok(lastPage.reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'catalog:0'));
  assert.doesNotMatch(JSON.stringify(lastPage), /Обновить|Главное меню/);
  assert.match((await d.send(`service:${service}`, { callback: true }))[0].text, /Описание/);
  for (let i = 0; i < 10; i++) await history(f.db, service);
  await history(f.db, service, { who: 999 });
  await f.db.query('UPDATE services SET active=false');
  assert.match((await d.send('requests:999', { callback: true }))[0].text, /страница 2/);
  assert.equal((await d.send('requests:0', { callback: true }))[0].reply_markup.inline_keyboard.filter(row => row[0].callback_data.startsWith('request:')).length, 8);
});
test('inbox batch dedup preserves state, strict order, retry and own-bot recovery', async t => {
  const f = await fixture(t), message = id => ({ update_id: id, message: { from: user, chat: { id: user.id, type: 'private' }, text: '/start' } });
  await queues.persistBatch(f.db, botId, [message(2), message(1)]);
  await queues.persistBatch(f.db, adminBotId, [message(1)]);
  const first = await queues.claimUpdate(f.db, botId, 120); assert.equal(first.update_id, '1');
  await queues.persistBatch(f.db, botId, [message(1)]);
  let again = (await f.db.query('SELECT * FROM telegram_updates WHERE bot_id=$1 AND update_id=1', [botId])).rows[0];
  assert.equal(again.status, 'processing'); assert.equal(again.attempts, 1);
  await queues.failUpdate(f.db, first, new Error('private data')); assert.equal(await queues.claimUpdate(f.db, botId, 120), null);
  await f.db.query("UPDATE telegram_updates SET status='processing',locked_until=clock_timestamp()-interval '1 second'");
  await queues.recover(f.db, botId);
  assert.equal((await f.db.query('SELECT status FROM telegram_updates WHERE bot_id=$1', [adminBotId])).rows[0].status, 'processing');
  await f.db.query('UPDATE telegram_updates SET next_attempt_at=NULL WHERE bot_id=$1', [botId]);
  again = await queues.claimUpdate(f.db, botId, 120); assert.equal(again.update_id, '1');
  let handled = false; await queues.processUpdate(f.db, first, async () => { handled = true; }); assert.equal(handled, false, 'stale owner rejected');
  await queues.processUpdate(f.db, again, async () => {});
  assert.equal((await queues.claimUpdate(f.db, botId, 120)).update_id, '2');
});
test('outbox retry_after survives restart, permanent failure, fencing and foreign isolation', async t => {
  const f = await fixture(t), s = settings(f);
  await transaction(f.db, async tx => {
    await queues.enqueueReply(tx, botId, user.id, 1, { text: 'Тест' });
    await queues.enqueueReply(tx, adminBotId, user.id, 1, { text: 'Чужой' });
  });
  let calls = 0;
  const delay = await sendNext({ db: f.db, botId, settings: s, api: { async call() { calls++; throw new TelegramError(429, 90); } } });
  assert.equal(delay, 90000);
  await sendNext({ db: f.db, botId, settings: s, api: { async call() { calls++; } } }); assert.equal(calls, 1);
  assert.equal((await f.db.query('SELECT attempts FROM notifications WHERE bot_id=$1', [adminBotId])).rows[0].attempts, 0);
  await f.db.query('UPDATE notifications SET next_attempt_at=NULL WHERE bot_id=$1', [botId]);
  await sendNext({ db: f.db, botId, settings: s, api: { async call() { throw new TelegramError(403); } } });
  assert.equal((await f.db.query('SELECT status FROM notifications WHERE bot_id=$1', [botId])).rows[0].status, 'failed');
  await f.db.query("UPDATE notifications SET status='pending',next_attempt_at=NULL WHERE bot_id=$1", [botId]);
  const old = await queues.claimNotification(f.db, botId, 120);
  await f.db.query("UPDATE notifications SET status='sending',locked_until=clock_timestamp()-interval '1 second'");
  await queues.recover(f.db, botId);
  const current = await queues.claimNotification(f.db, botId, 120);
  await queues.finishNotification(f.db, old, 77);
  assert.equal((await f.db.query('SELECT status FROM notifications WHERE bot_id=$1', [botId])).rows[0].status, 'sending');
  await queues.finishNotification(f.db, current, 88);
  assert.equal((await f.db.query('SELECT telegram_message_id FROM notifications WHERE bot_id=$1', [botId])).rows[0].telegram_message_id, '88');
  assert.equal((await f.db.query('SELECT status FROM notifications WHERE bot_id=$1', [adminBotId])).rows[0].status, 'sending');
});
test('session lock excludes second receiver and becomes available on close', async t => {
  const f = await fixture(t);
  const first = await acquireLeadership(f.db, botId, () => {});
  await assert.rejects(acquireLeadership(f.db, botId, () => {}), e => e.code === 'ALREADY_RUNNING');
  first.close(); const next = await acquireLeadership(f.db, botId, () => {}); next.close();
});
test('startup checks the schema before Telegram and leaves empty or outdated schemas untouched', async () => {
  for (const state of ['ready', 'empty', 'legacy']) {
    const f = await localDatabase({ empty: state === 'empty' });
    try {
      if (state === 'legacy') await f.db.query('ALTER TABLE requests DROP COLUMN client_comment');
      const before = await schemaSnapshot(f.db, f.schema);
      const stop = new AbortController(), methods = [];
      const api = { async call(method) { methods.push(method); return method === 'getMe' ? { id: Number(botId), is_bot: true } : true; } };
      const start = run({ db: f.db, api, settings: settings(f), signal: stop.signal, onReady() { stop.abort(); } });
      if (state === 'ready') {
        await start;
        assert.deepEqual(methods, ['getMe', 'deleteWebhook']);
      } else {
        await assert.rejects(start, { code: 'SCHEMA_INCOMPLETE' });
        assert.deepEqual(methods, []);
      }
      const inspect = createDatabase({ ...f.settings.db, options: f.options });
      try { assert.deepEqual(await schemaSnapshot(inspect, f.schema), before); } finally { await inspect.end(); }
    } finally { await f.close({ ended: true }); }
  }
});
test('runtime answers callbacks including groups, handles 409 and releases session', async t => {
  const f = await localDatabase(); let callbacks = 0, polls = 0;
  try {
    await queues.persistBatch(f.db, botId, [{ update_id: 1, callback_query: { id: 'q', from: user, message: { chat: { id: -10, type: 'group' } }, data: 'menu' } }]);
    const api = { async call(method, params, signal) {
      if (method === 'getMe') return { id: Number(botId), is_bot: true };
      if (method === 'answerCallbackQuery') { callbacks++; return true; }
      if (method === 'getUpdates') {
        polls++; assert.ok(!Object.hasOwn(params, 'offset'));
        while (!callbacks && !signal.aborted) await sleep(5);
        throw new TelegramError(409);
      }
      return true;
    } };
    await assert.rejects(run({ db: f.db, api, settings: settings(f) }), e => e.code === 409);
    assert.equal(callbacks, 1); assert.equal(polls, 1);
  } finally { await f.close({ ended: true }); }
});
test('real child SIGTERM saves already received batch, waits for commit and releases lock', async t => {
  const f = await fixture(t);
  const child = spawn(process.execPath, [new URL('./runtime-child.js', import.meta.url).pathname], {
    env: { ...process.env, TEST_CLIENT_SCHEMA: f.schema }, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  let errorText = ''; child.stderr.on('data', chunk => { errorText += chunk; });
  const exited = once(child, 'exit');
  const received = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('child timeout')), 15000);
    child.on('message', message => { if (message === 'batch') { clearTimeout(timeout); resolve(); } });
    child.once('exit', () => { clearTimeout(timeout); reject(new Error('child exited early')); });
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  await received; child.kill('SIGTERM');
  const [code] = await exited; assert.equal(code, 0, errorText);
  const row = (await f.db.query('SELECT * FROM telegram_updates WHERE bot_id=$1 AND update_id=10', [botId])).rows[0];
  assert.ok(row);
  const lock = await acquireLeadership(f.db, botId, () => {}); lock.close();
});
test('canonical schema constraints verified in isolated schema', async t => {
  const f = await fixture(t);
  const sql = readFileSync(new URL('./verify.sql', import.meta.url), 'utf8')
    .replaceAll('public.', `"${f.schema}".`).replace("table_schema = 'public'", `table_schema = '${f.schema}'`);
  await f.db.query(sql);
  assert.equal(await count(f.db, 'requests'), 0);
});

test('all contacts and optional comment survive atomic creation/replay; database enforces minimum and length', async t => {
  const f = await fixture(t), { service } = await seed(f.db);
  const d = { ...draft(service), contacts: { username: user.username, phone: '+79991234567', email: 'all@example.com' }, comment: '  Позвоните вечером\nПосле 18:00  ' };
  const first = await submit(f, d);
  assert.equal(first.request.client_comment, 'Позвоните вечером\nПосле 18:00');
  for (const type of ['username', 'phone', 'email']) assert.equal(first.request['client_' + type], d.contacts[type]);
  const again = await submit(f, { ...d, contacts: {}, comment: 'changed' });
  assert.equal(again.request.id, first.request.id); assert.equal(again.request.client_comment, first.request.client_comment);
  assert.equal(await count(f.db, 'notifications'), 1);
  await assert.rejects(f.db.query('UPDATE requests SET client_username=NULL,client_phone=NULL,client_email=NULL'), e => e.code === '23514');
  await assert.rejects(f.db.query('UPDATE requests SET client_comment=$1', ['x'.repeat(3001)]), e => e.code === '23514');
  await assert.rejects(f.db.query("UPDATE requests SET client_comment=' '"), e => e.code === '23514');
  assert.equal((await ownRequest(f.db, first.request.id, user.id)).client_comment, first.request.client_comment);
});
test('typed comment submits immediately with the current username and opens the catalog again', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = dialog(f);
  await d.reachComment(service);
  assert.match((await d.send('x'.repeat(3001)))[0].text, /3000/);
  const comment = '🔧'.repeat(3000);
  const [saved] = await d.send(comment, { sender: { id: user.id, username: 'Changed' } });
  assert.match(saved.text, /^Мы получили ваш запрос\. В ближайшее время исполнитель свяжется с вами/);
  assert.deepEqual(saved.reply_markup.inline_keyboard.flat().map(b => b.text), ['Создать ещё один запрос']);
  const { rows: [r] } = await f.db.query('SELECT * FROM requests');
  assert.equal(r.client_username, 'Changed');
  assert.equal(r.client_comment, comment);
  assert.ok(saved.text.endsWith(comment));
  assert.equal(d.getDraft(), undefined);
  const [catalog] = await d.send(saved.reply_markup.inline_keyboard[0][0].callback_data, { callback: true });
  assert.equal(catalog.text, 'Чем мы можем вам помочь?');
});
test('a rate-limited typed comment is retained for retry after the cooldown', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = dialog(f);
  const recent = await history(f.db, service);
  await d.reachComment(service);
  const [limited] = await d.send('После обеда');
  const retry = limited.reply_markup.inline_keyboard[0][0];
  assert.equal(retry.text, 'Повторить отправку');
  assert.equal(await count(f.db, 'requests'), 1);
  await f.db.query("UPDATE requests SET created_at=now()-interval '2 days' WHERE id=$1", [recent.id]);
  const [saved] = await d.send(retry.callback_data, { callback: true });
  assert.match(saved.text, /Комментарий: После обеда/);
  await d.send(retry.callback_data, { callback: true });
  assert.equal(await count(f.db, 'requests'), 2);
});
test('username disappears at submission: collect a fallback contact and retain the comment', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = dialog(f);
  await d.reachComment(service);
  const sender = { id: user.id };
  const [contacts] = await d.send('Вечером', { sender });
  assert.match(contacts.text, /телефон или email/);
  await d.send(`c:${d.getDraft().revision}:email`, { callback: true, sender });
  await d.send('mail@example.com', { sender });
  const { rows: [r] } = await f.db.query('SELECT * FROM requests');
  assert.equal(r.client_username, null);
  assert.equal(r.client_email, 'mail@example.com');
  assert.equal(r.client_comment, 'Вечером');
});
test('assigned request enqueues exactly one executor event and admin event, repeats preserve both; client never sends them', async t => {
  const f = await fixture(t), { service, ids } = await seed(f.db, { executors: 1 });
  const d = { ...draft(service), comment: 'Вечером', contacts: { username: user.username, phone: '+79991234567', email: 'all@example.com' } };
  const results = await Promise.all(Array.from({ length: 4 }, () => submit(f, d)));
  assert.equal(new Set(results.map(r => r.request.id)).size, 1);
  const request = results[0].request;
  const events = (await f.db.query('SELECT * FROM notifications ORDER BY id')).rows;
  assert.equal(events.length, 2);
  const event = events.find(e => e.bot_id === executorBotId);
  assert.ok(event); assert.equal(event.recipient_chat_id, '600000001');
  assert.equal(event.request_id, request.id); assert.equal(event.executor_id, ids[0]);
  assert.deepEqual(event.payload, { v: 1, type: 'request_assigned' });
  assert.equal(event.event_key, `${executorBotId}:600000001:request-assigned:${request.id}:${ids[0]}`);
  assert.equal(event.status, 'pending'); assert.equal(event.attempts, 0);
  assert.ok(events.some(e => e.bot_id === adminBotId && e.payload.type === 'request_created'));
  await sendNext({ db: f.db, botId, settings: settings(f), api: { call() { assert.fail('Client must not send foreign notifications'); } } });
  assert.deepEqual((await f.db.query('SELECT * FROM notifications ORDER BY id')).rows, events);
  await f.db.query('UPDATE executors SET active=false');
  await f.db.query('UPDATE services SET active=false');
  assert.equal((await submit(f, d)).request.id, request.id);
  assert.equal(await count(f.db, 'notifications'), 2);
});
test('executor notification failure rolls back request and admin event; retry keeps submission key', async t => {
  const f = await fixture(t), { service } = await seed(f.db, { executors: 1 }), d = draft(service);
  await f.db.query("ALTER TABLE notifications ADD CONSTRAINT test_executor_failure CHECK(payload->>'type' <> 'request_assigned')");
  await assert.rejects(submit(f, d));
  assert.equal(await count(f.db, 'requests'), 0); assert.equal(await count(f.db, 'notifications'), 0);
  await f.db.query('ALTER TABLE notifications DROP CONSTRAINT test_executor_failure');
  const result = await submit(f, d);
  assert.equal(result.request.submission_key, d.submissionKey);
  assert.equal(await count(f.db, 'notifications'), 2);
});
test('assigned request rejected by limits emits no executor event', async t => {
  const f = await fixture(t), { service } = await seed(f.db, { executors: 1 });
  await submit(f, draft(service));
  assert.ok((await submit(f, draft(service))).limited);
  assert.equal(await count(f.db, 'requests'), 1);
  assert.equal((await f.db.query('SELECT count(*)::int AS n FROM notifications WHERE bot_id=$1', [executorBotId])).rows[0].n, 1);
});

test('disabled limits allow concurrent requests beyond all four quotas; events and idempotency remain; re-enable counts history', async t => {
  const f = await fixture(t), { service, ids } = await seed(f.db, { executors: 2 });
  const s = settings(f), disabled = { ...s, limitsEnabled: false };
  const at = await ago(f.db, 10);
  for (let i = 0; i < 30; i++) await history(f.db, service, { at });
  const now = (await f.db.query('SELECT clock_timestamp()::text AS at')).rows[0].at;
  assert.equal((await checkLimits(f.db, user.id, s.limits, now)).length, 4);
  const a = draft(service), b = draft(service);
  const created = await Promise.all([submit(f, a, user, disabled), submit(f, b, user, disabled)]);
  assert.ok(created.every(result => result.request && !result.limited));
  assert.deepEqual(new Set(created.map(result => result.request.executor_id)), new Set(ids));
  assert.equal(await count(f.db, 'requests'), 32);
  const events = (await f.db.query("SELECT payload->>'type' AS type,count(*)::int AS count FROM notifications GROUP BY payload->>'type' ORDER BY type")).rows;
  assert.deepEqual(events, [{ type: 'request_assigned', count: 2 }, { type: 'request_created', count: 2 }]);
  assert.equal((await submit(f, a, user, disabled)).request.id, created[0].request.id);
  assert.equal((await submit(f, a, user, s)).request.id, created[0].request.id);
  await assert.rejects(submit(f, a, { id: 999 }, disabled), /недоступна/);
  assert.equal(await count(f.db, 'notifications'), 4);
  const blocked = await submit(f, draft(service), user, s);
  assert.ok(blocked.limited); assert.equal(blocked.reasons.length, 4);
  assert.equal(await count(f.db, 'requests'), 32);
  await f.db.query('UPDATE services SET active=false WHERE id=$1', [service]);
  await assert.rejects(submit(f, draft(service), user, disabled), /недоступен/);
});

test('start opens catalog, selecting a job skips only blank descriptions', async t => {
  const f = await fixture(t), d = dialog(f);
  assert.match((await d.send('/start'))[0].text, /нет/);
  const { service } = await seed(f.db);
  const [catalog] = await d.send('/start');
  assert.equal(catalog.text, 'Чем мы можем вам помочь?');
  const select = catalog.reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal(select, `service:${service}`);
  const [details] = await d.send(select, { callback: true });
  assert.match(details.text, /Описание/);
  const [name] = await d.send(details.reply_markup.inline_keyboard[0][0].callback_data, { callback: true });
  assert.equal(name.text, 'Как к вам обращаться?');
  for (const description of ['', '   ']) {
    await f.db.query('UPDATE services SET description=$1 WHERE id=$2', [description, service]);
    assert.equal((await d.send(select, { callback: true }))[0].text, name.text);
    assert.equal(d.getDraft().serviceId, service);
  }
});
test('service selection respects commit and revalidates availability when skipping the comment', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = dialog(f);
  await assert.rejects(d.send(`pick:${service}`, { callback: true, beforeCommit: () => { throw new Error('forced rollback'); } }));
  assert.equal(d.getDraft(), undefined);
  const row = (await f.db.query("SELECT * FROM telegram_updates WHERE status='processing'")).rows[0];
  await queues.processUpdate(f.db, row, (tx, update) => d.handlers.handle(tx, update));
  assert.equal(d.getDraft().serviceId, service);
  const [comment] = await d.send('Клиент');
  const save = comment.reply_markup.inline_keyboard[0][0].callback_data;
  await f.db.query('UPDATE services SET active=false WHERE id=$1', [service]);
  assert.match((await d.send(save, { callback: true }))[0].text, /недоступен/);
  await f.db.query('DELETE FROM services WHERE id=$1', [service]);
  assert.match((await d.send(save, { callback: true }))[0].text, /недоступен/);
  assert.equal(await count(f.db, 'requests'), 0);
  assert.equal((await f.db.query('SELECT count(*)::int AS n FROM notifications WHERE bot_id=$1', [adminBotId])).rows[0].n, 0);
});

test('request and limit events fan out only to active subscribers; retries never backfill', async t => {
  const f = await fixture(t), { service } = await seed(f.db), s = settings(f);
  await f.db.query(`INSERT INTO admins(telegram_user_id,name,active,notify_new_requests) VALUES
    (800000010,'Subscribed',true,true),(800000011,'Unsubscribed',true,false),(800000012,'Inactive',false,true)`);
  const d = draft(service), first = await submit(f, d);
  let events = (await f.db.query('SELECT * FROM notifications ORDER BY recipient_chat_id')).rows;
  assert.deepEqual(events.map(e => e.recipient_chat_id), [recipient, '800000010']);
  assert.ok(events.every(e => e.event_key === `${adminBotId}:${e.recipient_chat_id}:request-created:${first.request.id}`));
  await f.db.query('UPDATE admins SET notify_new_requests=true WHERE telegram_user_id=800000011');
  await submit(f, d);
  assert.equal(await count(f.db, 'notifications'), 2, 'idempotent repeat does not notify a newly subscribed admin');
  const limits = { ...s, limits: [{ kind: 'global_short', personal: false, limit: 1, seconds: 60 }] };
  for (let i=0; i<3; i++) assert.ok((await submit(f, draft(service), { id: 700000010 }, limits)).limited);
  events = (await f.db.query("SELECT * FROM notifications WHERE payload->>'type'='global_limit' ORDER BY recipient_chat_id")).rows;
  assert.deepEqual(events.map(e => e.recipient_chat_id), [recipient, '800000010', '800000011']);
  assert.equal(await count(f.db, 'requests'), 1);
});
test('one subscriber insertion failure rolls back every event and request', async t => {
  const f = await fixture(t), { service } = await seed(f.db), d = draft(service);
  await f.db.query("INSERT INTO admins(telegram_user_id,name,notify_new_requests) VALUES(800000010,'Second',true)");
  await f.db.query('ALTER TABLE notifications ADD CONSTRAINT test_recipient_failure CHECK(recipient_chat_id<>800000010)');
  await assert.rejects(submit(f, d));
  assert.equal(await count(f.db, 'notifications'), 0); assert.equal(await count(f.db, 'requests'), 0);
  await f.db.query('ALTER TABLE notifications DROP CONSTRAINT test_recipient_failure');
  assert.ok((await submit(f, d)).request); assert.equal(await count(f.db, 'notifications'), 2);
});
test('creation waits for concurrent unsubscribe and rechecks the flag after the lock', async t => {
  const f = await fixture(t), { service } = await seed(f.db);
  const connection = await f.db.connect();
  try {
    await connection.query('BEGIN');
    await connection.query('UPDATE admins SET notify_new_requests=false');
    const pending = submit(f, draft(service));
    await connection.query('COMMIT');
    assert.ok((await pending).request);
    assert.equal(await count(f.db, 'notifications'), 0);
  } finally { await connection.query('ROLLBACK'); connection.release(); }
});
