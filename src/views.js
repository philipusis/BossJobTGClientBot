export const button = (text, callback_data) => ({ text, callback_data });
export const inline = (text, rows) => ({ text, reply_markup: { inline_keyboard: rows } });
export const menu = () => inline('Главное меню', [
  [button('📝 Создать запрос', 'catalog:0')], [button('📋 Мои запросы', 'requests:0')], [button('Помощь', 'help')]
]);
export const clearKeyboard = text => ({ text, reply_markup: { remove_keyboard: true } });
export const dateText = value => new Date(value).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК';
export const cancelRow = draft => [button('❌ Отмена', `d:${draft.revision}:cancel`)];
export const namePrompt = draft => inline('Как к вам обращаться?', [cancelRow(draft)]);
export const contactsText = contacts => [
  contacts.username ? `Telegram: @${contacts.username}` : '',
  contacts.phone ? `Телефон: ${contacts.phone}` : '',
  contacts.email ? `Email: ${contacts.email}` : ''
].filter(Boolean).join('\n');
export const contactPrompt = draft => {
  const removeButtons = [['username', 'Telegram'], ['phone', 'телефон'], ['email', 'email']]
    .filter(([type]) => draft.contacts[type])
    .map(([type, label]) => button(`Убрать ${label}`, `remove:${draft.revision}:${type}`));
  return inline(`Укажите один или несколько контактов для связи. Минимум один обязателен. Telegram использует логин вашего аккаунта.\n\n${contactsText(draft.contacts) || 'Контакты пока не указаны.'}`, [
    [button('Telegram', `c:${draft.revision}:username`)],
    [button('Телефон', `c:${draft.revision}:phone`)],
    [button('Email', `c:${draft.revision}:email`)],
    ...(removeButtons.length ? [removeButtons] : []),
    [button('Далее ➡️', `c:${draft.revision}:done`)], cancelRow(draft)
  ]);
};
export const commentPrompt = draft => inline('Можете оставить комментарий к запросу (до 1500 символов) или пропустить этот шаг.', [
  [button(draft.comment ? 'Убрать комментарий' : 'Пропустить', `comment:${draft.revision}:skip`)],
  ...(draft.comment ? [[button('Оставить комментарий', `comment:${draft.revision}:keep`)]] : []), cancelRow(draft)
]);
export const preview = draft => inline(`Проверьте запрос\nВид работ: ${draft.title.slice(0, 200)}\nКлиент: ${draft.name}\n${contactsText(draft.contacts)}${draft.comment ? `\nКомментарий: ${draft.comment}` : ''}`, [
  [button('💾 Сохранить', `save:${draft.submissionKey}:${draft.revision}`)],
  [button('✏️ Редактировать', `d:${draft.revision}:edit`)], cancelRow(draft)
]);
export const editMenu = draft => inline('Что исправить?', [
  [button('Клиент', `d:${draft.revision}:name`), button('Контакты', `d:${draft.revision}:contact`)],
  [button('Комментарий', `d:${draft.revision}:comment`), button('Вид работ', `d:${draft.revision}:service`)],
  [button('К предпросмотру', `d:${draft.revision}:preview`)], cancelRow(draft)
]);
export const requestCard = r => inline(`Запрос\nСоздан: ${dateText(r.created_at)}\nВид работ: ${r.title.slice(0, 200)}\nКлиент: ${r.client_name.slice(0, 200)}\n${contactsText({username: r.client_username, phone: r.client_phone, email: r.client_email})}${r.client_comment ? `\nКомментарий: ${r.client_comment}` : ''}`, [
  [button('К моим запросам', 'requests:0')], [button('Главное меню', 'menu')]
]);
export const success = request => {
  const card = requestCard(request);
  return { ...card, text: `Запрос создан. В ближайшее время наш исполнитель с вами свяжется\n\n${card.text}` };
};
export const pageNumber = value => /^\d{1,7}$/.test(value || '') ? Number(value) : 0;
export function navigation(prefix, page, hasNext) {
  const rows = [], pages = [];
  if (page > 0) pages.push(button('← Назад', `${prefix}:${page - 1}`));
  if (hasNext) pages.push(button('Далее ➡️', `${prefix}:${page + 1}`));
  if (pages.length) rows.push(pages);
  rows.push([button('🔄 Обновить', `${prefix}:${page}`)], [button('Главное меню', 'menu')]);
  return rows;
}
export async function catalog(tx, requestedPage = 0, draft = null) {
  const pageSize = 8;
  const { rows: [{ count }] } = await tx.query('SELECT count(*)::integer AS count FROM services WHERE active');
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(count / pageSize) - 1));
  const { rows } = await tx.query('SELECT id,title FROM services WHERE active ORDER BY sort_order,id LIMIT $1 OFFSET $2', [pageSize, page * pageSize]);
  const prefix = draft ? `catalogEdit:${draft.revision}` : 'catalog';
  return inline(count ? `Выберите вид работ · страница ${page + 1}` : 'Сейчас доступных видов работ нет. Попробуйте позже.', [
    ...rows.map(s => [button(s.title.slice(0, 60), draft ? `serviceEdit:${draft.revision}:${s.id}` : `service:${s.id}`)]),
    ...navigation(prefix, page, page * pageSize + rows.length < count), ...(draft ? [cancelRow(draft)] : [])
  ]);
}
export async function serviceView(tx, id, draft = null) {
  const { rows: [service] } = await tx.query('SELECT * FROM services WHERE id=$1 AND active', [id]);
  if (!service) return inline('Вид работ больше недоступен. Обновите каталог.', [[button('Виды работ', 'catalog:0')]]);
  return inline(`${service.title.slice(0, 200)}\n\n${service.description.slice(0, 1500) || 'Описание пока не добавлено.'}`, [
    [button('Далее ➡️', draft ? `pickEdit:${draft.revision}:${service.id}` : `pick:${service.id}`)],
    [button('К каталогу', draft ? `catalogEdit:${draft.revision}:0` : 'catalog:0')], ...(draft ? [cancelRow(draft)] : [])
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
    ...navigation('requests', page, page * pageSize + rows.length < count)
  ]);
}
