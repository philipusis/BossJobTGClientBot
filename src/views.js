export const button = (text, callback_data) => ({ text, callback_data });
export const inline = (text, rows) => ({ text, reply_markup: { inline_keyboard: rows } });
export const newRequest = () => button('Создать ещё один запрос', 'catalog:0');
export const clearKeyboard = text => ({ text, reply_markup: { remove_keyboard: true } });
export const dateText = value => new Date(value).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК';
export const cancelRow = draft => [button('❌ Отмена', `d:${draft.revision}:cancel`)];
export const namePrompt = draft => inline('Как к вам обращаться?', [cancelRow(draft)]);
export const contactsText = contacts => [
  contacts.username ? `Telegram: @${contacts.username}` : '',
  contacts.phone ? `Телефон: ${contacts.phone}` : '',
  contacts.email ? `Email: ${contacts.email}` : ''
].filter(Boolean).join('\n');
export const contactPrompt = draft => inline('Как с вами связаться? Укажите телефон или email.', [
  [button('Телефон', `c:${draft.revision}:phone`), button('Email', `c:${draft.revision}:email`)], cancelRow(draft)
]);
export const submitButton = (draft, label) => button(label, `save:${draft.submissionKey}:${draft.revision}`);
export const commentPrompt = draft => inline('Если хотите, оставьте дополнительный комментарий', [
  [submitButton(draft, 'Пропустить')], cancelRow(draft)
]);
export const requestCard = r => inline(`Запрос\nСоздан: ${dateText(r.created_at)}\nВид работ: ${r.title.slice(0, 200)}\nКлиент: ${r.client_name.slice(0, 200)}\n${contactsText({username: r.client_username, phone: r.client_phone, email: r.client_email})}${r.client_comment ? `\nКомментарий: ${r.client_comment}` : ''}`, [
  [newRequest()]
]);
export const success = request => {
  const card = requestCard(request);
  return { ...card, text: `Мы получили ваш запрос. В ближайшее время исполнитель свяжется с вами\n\n${card.text}` };
};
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
    ...rows.map(s => [button(s.title.slice(0, 60), `service:${s.id}`)]),
    ...navigation('catalog', page, page * pageSize + rows.length < count)
  ]);
}
export function serviceView(service) {
  return inline(`${service.title.slice(0, 200)}\n\n${service.description.slice(0, 1500)}`, [
    [button('Далее ➡️', `pick:${service.id}`)], [button('К каталогу', 'catalog:0')]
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
