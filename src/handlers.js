import { randomBytes, randomUUID } from 'node:crypto';
import { context, clientName, contact, ownContact, accountUsername, clientComment, UserError, validId } from './input.js';
import { enqueueReply } from './queues.js';
import { createRequest, previousRequest, ownRequest } from './requests.js';
import * as view from './views.js';

const expired = 'Незавершённое действие устарело или бот был перезапущен. Начните создание запроса заново.';
const revision = () => randomBytes(4).toString('hex');
export class Handlers {
  constructor({ botId, settings, now = Date.now }) {
    Object.assign(this, { botId, settings, now });
    this.drafts = new Map();
  }
  async handle(tx, row) {
    const ctx = context(row.payload);
    if (!ctx) return; // callback acknowledgement is independent of access.
    const key = `${this.botId}:${ctx.chat.id}:${ctx.user.id}:request`;
    const stored = this.drafts.get(key);
    let draft = stored && stored.expires > this.now() ? structuredClone(stored) : null;
    let changed = false;
    const change = () => {
      changed = true;
      draft.revision = revision();
      draft.expires = this.now() + this.settings.draftTtl;
    };
    const check = (nonce, stages) => {
      if (!draft || draft.revision !== nonce || (stages && !stages.includes(draft.stage))) throw new UserError(expired);
    };
    const username = accountUsername(ctx.user.username);
    const askComment = () => {
      draft.stage = 'comment'; change();
      return view.commentPrompt(draft);
    };
    const submit = async () => {
      if (draft.contacts.username) {
        if (!username) {
          draft.contacts = {};
          draft.resumeSubmit = true;
          draft.stage = 'contact'; change();
          return view.contactPrompt(draft);
        }
        draft.contacts.username = username;
      }
      const result = await createRequest(tx, ctx.user, draft, this.settings);
      if (result.limited) {
        draft.stage = 'retry'; change();
        return view.inline(`Сейчас действует ограничение на новые запросы. Повторите не раньше ${view.dateText(new Date(result.retryAt.getTime() + 1000))}. При новых запросах других клиентов время может измениться.`, [
          [view.submitButton(draft, 'Повторить отправку')], view.cancelRow(draft)
        ]);
      }
      const saved = await ownRequest(tx, result.request.id, ctx.user.id);
      draft = null; changed = true;
      return view.success(saved);
    };
    let messages;
    try {
      const data = ctx.callback?.data || '';
      const [action, arg, value] = data.split(':');
      const text = ctx.message?.text?.trim();
      const command = text?.match(/^\/(start|help|cancel|menu)(?:@\w+)?(?:\s|$)/)?.[1];
      if (action === 'd' && value === 'cancel') check(arg);
      if (['start','menu','cancel'].includes(command) || ['menu','catalog'].includes(action) || (action === 'd' && value === 'cancel')) {
        const removeKeyboard = draft?.stage === 'phone';
        draft = null; changed = true;
        const catalog = await view.catalog(tx, action === 'catalog' ? view.pageNumber(arg) : 0);
        messages = removeKeyboard ? [view.clearKeyboard('Диалог отменён.'), catalog] : catalog;
      } else if (command === 'help' || action === 'help') {
        messages = view.inline('Выберите вид работ и введите имя. Для связи используем ваш ник в Telegram или попросим телефон или email. Отправьте комментарий или нажмите «Пропустить», чтобы создать запрос. /cancel отменяет диалог.', [[view.button('Создать запрос', 'catalog:0')]]);
      } else if (action === 'save') {
        const existing = await previousRequest(tx, arg, ctx.user.id);
        if (existing) messages = view.success(await ownRequest(tx, existing.id, ctx.user.id));
        else {
          check(value, ['comment','retry']);
          if (draft.submissionKey !== arg) throw new UserError(expired);
          messages = await submit();
        }
      } else if (['service','pick'].includes(action) && validId(arg)) {
        const { rows: [service] } = await tx.query('SELECT id,title,description FROM services WHERE id=$1 AND active', [arg]);
        if (!service) throw new UserError('Вид работ больше недоступен. Выберите другой.');
        if (action === 'service' && service.description.trim()) {
          draft = null; changed = true;
          messages = view.serviceView(service);
        } else {
          draft = { serviceId: service.id, submissionKey: randomUUID(), contacts: {}, comment: null, stage: 'name' };
          change(); messages = view.namePrompt(draft);
        }
      } else if (action === 'requests') {
        messages = await view.requestsView(tx, ctx.user.id, view.pageNumber(arg));
      } else if (action === 'request' && validId(arg)) {
        messages = view.requestCard(await ownRequest(tx, arg, ctx.user.id));
      } else if (action === 'c' && ['phone','email'].includes(value)) {
        check(arg, ['contact']);
        draft.stage = value; change();
        messages = value === 'phone' ? { text: 'Введите телефон или отправьте свой контакт. /cancel — отмена.',
            reply_markup: { keyboard: [[{ text: 'Отправить мой телефон', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } } :
            view.inline('Введите email.', [view.cancelRow(draft)]);
      } else if (ctx.message && draft) {
        if (draft.stage === 'name') {
          draft.name = clientName(text);
          if (username) { draft.contacts.username = username; messages = askComment(); }
          else { draft.stage = 'contact'; change(); messages = view.contactPrompt(draft); }
        } else if (['phone', 'email'].includes(draft.stage)) {
          const entered = ctx.message.contact ? (draft.stage === 'phone' ? ownContact(ctx.message, ctx.user) : contact('email', '')) : contact(draft.stage, text);
          draft.contacts[entered.type] = entered.value;
          const next = draft.resumeSubmit ? await submit() : askComment();
          messages = entered.type === 'phone' ? [view.clearKeyboard('Телефон указан.'), next] : next;
        } else if (draft.stage === 'comment') {
          if (typeof text !== 'string') throw new UserError('Отправьте комментарий текстом или нажмите «Пропустить».');
          draft.comment = clientComment(text); messages = await submit();
        } else throw new UserError('Используйте кнопки текущего шага или /cancel.');
      } else throw new UserError(expired);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      // Validation errors must not commit partially modified in-memory state.
      changed = false;
      messages = view.inline(error.message, [[view.button('Создать запрос', 'catalog:0')]]);
    }
    const list = Array.isArray(messages) ? messages : [messages];
    for (let i = 0; i < list.length; i++) await enqueueReply(tx, this.botId, ctx.chat.id, `${row.update_id}:${i}`, list[i]);
    return () => {
      for (const [k, d] of this.drafts) if (d.expires <= this.now()) this.drafts.delete(k);
      if (changed) {
        if (draft) this.drafts.set(key, draft);
        else this.drafts.delete(key);
      }
    };
  }
}
