import { randomUUID } from 'node:crypto';
import { accountUsername } from './input.js';

export const button = (text, callback_data) => ({ text, callback_data });
export const inline = (text, rows) => ({ text, reply_markup: { inline_keyboard: rows } });
export const newRequest = () => button('Создать ещё один запрос', 'catalog:0');
export const dateText = value => new Date(value).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК';
export const contactsText = contacts => [
  contacts.username ? `Telegram: @${contacts.username}` : '',
  contacts.phone ? `Телефон: ${contacts.phone}` : '',
  contacts.email ? `Email: ${contacts.email}` : ''
].filter(Boolean).join('\n');
export const requestCard = r => inline(`Запрос\nСоздан: ${dateText(r.created_at)}\nВид работ: ${r.title.slice(0, 200)}\nКлиент: ${r.client_name.slice(0, 200)}\n${contactsText({username: r.client_username, phone: r.client_phone, email: r.client_email})}${r.client_comment ? `\nКомментарий: ${r.client_comment}` : ''}`, [
  [newRequest()]
]);
export function success(request) {
  const rows = [];
  let text = 'Ваш запрос принят.';
  if (request.executor_id) {
    const name = request.executor_name;
    const username = accountUsername(request.executor_username);
    if (username) {
      rows.push([{ text: 'Написать исполнителю', url: `https://t.me/${username}` }]);
    }
    if (username || request.client_username || request.client_phone || request.client_email) {
      text += ` В ближайшее время с вами свяжется ${name}` +
        (username ? ', или вы можете написать в чат прямо сейчас.' : '.');
    } else {
      text += ` Исполнитель — ${name}. У вас и у исполнителя нет публичного контакта для связи в Telegram.`;
    }
  } else {
    text += ' Исполнитель пока не назначен.';
  }
  rows.push([newRequest()]);
  return inline(text, rows);
}
export const pageNumber = value => /^\d{1,7}$/.test(value || '') ? Number(value) : 0;
export function navigation(prefix, page, hasNext) {
  const rows = [], pages = [];
  if (page > 0) pages.push(button('← Назад', `${prefix}:${page - 1}`));
  if (hasNext) pages.push(button('Далее ➡️', `${prefix}:${page + 1}`));
  if (pages.length) rows.push(pages);
  return rows;
}
export async function catalog(tx, requestedPage = 0) {
  const pageSize = 8;
  const { rows: [{ count }] } = await tx.query('SELECT count(*)::integer AS count FROM services WHERE active');
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(count / pageSize) - 1));
  const { rows } = await tx.query('SELECT id,title FROM services WHERE active ORDER BY sort_order,id LIMIT $1 OFFSET $2', [pageSize, page * pageSize]);
  return inline(count ? 'Чем мы можем вам помочь?' : 'Сейчас доступных видов работ нет. Попробуйте позже.', [
    ...rows.map(s => [button(s.title.slice(0, 60), `service:${s.id}:${randomUUID()}`)]),
    ...navigation('catalog', page, page * pageSize + rows.length < count)
  ]);
}
export async function requestsView(tx, userId, requestedPage = 0) {
  const pageSize = 8;
  const { rows: [{ count }] } = await tx.query('SELECT count(*)::integer AS count FROM requests WHERE client_telegram_user_id=$1', [userId]);
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(count / pageSize) - 1));
  const { rows } = await tx.query(`SELECT r.id,r.created_at,s.title FROM requests r JOIN services s ON s.id=r.service_id
    WHERE client_telegram_user_id=$1 ORDER BY r.created_at DESC,r.id DESC LIMIT $2 OFFSET $3`, [userId, pageSize, page * pageSize]);
  return inline(count ? `Ваши запросы · страница ${page + 1}` : 'У вас пока нет запросов.', [
    ...rows.map(r => [button(`${dateText(r.created_at)} · ${r.title.slice(0, 45)}`, `request:${r.id}`)]),
    ...navigation('requests', page, page * pageSize + rows.length < count), [newRequest()]
  ]);
}
