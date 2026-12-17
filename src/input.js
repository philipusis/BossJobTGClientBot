export class UserError extends Error {}
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const validId = value => /^[1-9]\d{0,18}$/.test(String(value)) && BigInt(value) <= 9223372036854775807n;
export function clientName(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 200 || /[\x00-\x1f\x7f]/.test(text)) throw new UserError('Имя должно содержать от 1 до 200 символов без переносов строк.');
  return text;
}
export const accountUsername = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value) ? value : null;
export function contact(type, value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (type === 'username' && accountUsername(text)) return { type, value: text };
  if (type === 'email' && text.length <= 254 && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(text) && !text.startsWith('.') && !text.split('@')[0].endsWith('.') && !text.includes('..') && text.split('@')[0].length <= 64) return { type, value: text };
  if (type === 'phone' && /^[+\d ()-]+$/.test(text)) {
    const phone = text.replace(/[ ()-]/g, '');
    if (/^\+?[1-9]\d{6,14}$/.test(phone)) return { type, value: phone };
  }
  throw new UserError(type === 'username' ? 'У аккаунта нет доступного username. Выберите телефон или email.' :
    type === 'phone' ? 'Введите телефон: от 7 до 15 цифр, можно с +, пробелами и скобками.' : 'Введите корректный email, например name@example.com.');
}
export function ownContact(message, user) {
  if (!message.contact || String(message.contact.user_id) !== String(user.id)) throw new UserError('Отправьте свой контакт кнопкой или введите телефон текстом. Чужой контакт не подходит.');
  return contact('phone', message.contact.phone_number);
}
export const contactText = value => value.type === 'username' ? '@' + value.value : value.value;
export const contactTypes = ['username', 'phone', 'email'];
export function validatedContacts(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values) ||
      Object.keys(values).some(type => !contactTypes.includes(type))) throw new UserError('Укажите хотя бы один контакт для связи.');
  const result = {};
  for (const type of contactTypes) {
    if (values[type] !== undefined && values[type] !== null) result[type] = contact(type, values[type]).value;
  }
  if (!Object.keys(result).length) throw new UserError('Укажите хотя бы один контакт для связи.');
  return result;
}
export function clientComment(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new UserError('Отправьте комментарий текстом или нажмите «Пропустить».');
  const text = value.trim();
  if ([...text].length > 3000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
    throw new UserError('Комментарий — не более 3000 символов, без управляющих символов.');
  }
  return text || null;
}

// Persist only fields used by this application; forwarded/replied messages and
// unrelated Telegram payloads must not become an accidental data archive.
export function sanitizeUpdate(update) {
  const user = value => value ? { id: value.id, is_bot: value.is_bot, username: value.username } : undefined;
  const chat = value => value ? { id: value.id, type: value.type } : undefined;
  const result = { update_id: update.update_id };
  if (update.message) {
    const m = update.message;
    result.message = { from: user(m.from), chat: chat(m.chat), text: typeof m.text === 'string' ? [...m.text].slice(0, 4096).join('') : undefined };
    if (m.contact) result.message.contact = { user_id: m.contact.user_id, phone_number: m.contact.phone_number?.slice(0, 100) };
  }
  if (update.callback_query) {
    const q = update.callback_query;
    result.callback_query = { id: q.id, from: user(q.from), data: q.data?.slice(0, 64),
      message: q.message ? { chat: chat(q.message.chat) } : undefined };
  }
  return result;
}
export function context(update) {
  const callback = update.callback_query;
  const message = update.message;
  const user = callback?.from || message?.from;
  const chat = callback?.message?.chat || message?.chat;
  if (!user || user.is_bot || !chat || chat.type !== 'private' || String(chat.id) !== String(user.id)) return null;
  return { user, chat, callback, message };
}
