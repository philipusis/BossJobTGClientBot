export class UserError extends Error {}
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const validId = value => /^[1-9]\d{0,18}$/.test(String(value)) && BigInt(value) <= 9223372036854775807n;
export const accountUsername = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value) ? value : null;

export function profileName(user) {
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ').replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return [...name].slice(0, 200).join('') || accountUsername(user.username) || 'Клиент';
}

// Persist only fields used by this application; forwarded/replied messages and
// unrelated Telegram payloads must not become an accidental data archive.
export function sanitizeUpdate(update) {
  const user = value => value ? { id: value.id, is_bot: value.is_bot, first_name: value.first_name, last_name: value.last_name, username: value.username } : undefined;
  const chat = value => value ? { id: value.id, type: value.type } : undefined;
  const result = { update_id: update.update_id };
  if (update.message) {
    const m = update.message;
    result.message = { from: user(m.from), chat: chat(m.chat), text: typeof m.text === 'string' ? [...m.text].slice(0, 4096).join('') : undefined };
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
