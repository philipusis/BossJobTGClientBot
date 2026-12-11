import { randomBytes, randomUUID } from 'node:crypto';
import { context, clientName, contact, ownContact, validatedContacts, clientComment, UserError, validId } from './input.js';
import { enqueueReply } from './queues.js';
import { createRequest, previousRequest, ownRequest } from './requests.js';
import * as view from './views.js';

const expired = 'Незавершённое действие устарело или бот был перезапущен. Начните создание запроса заново через меню.';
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
    const showPreview = () => {
      validatedContacts(draft.contacts);
      draft.submissionKey ||= randomUUID();
      draft.stage = 'preview'; change();
      return view.preview(draft);
    };
    const startDraft = service => {
      draft = { serviceId: service.id, title: service.title, contacts: {}, comment: null, stage: 'name' };
      change();
      return view.namePrompt(draft);
    };
    let messages;
    try {
      const data = ctx.callback?.data || '';
      const [action, arg, value] = data.split(':');
      const text = ctx.message?.text?.trim();
      const command = text?.match(/^\/(start|help|cancel|menu)(?:@\w+)?(?:\s|$)/)?.[1];
      if (command === 'cancel' || ['start', 'menu'].includes(command) || action === 'menu') {
        draft = null; changed = true;
        messages = [view.clearKeyboard(command === 'cancel' ? 'Незавершённый диалог отменён. Созданные запросы сохранены.' : 'Здесь можно создать запрос и посмотреть свои запросы.'), view.menu()];
      } else if (command === 'help' || action === 'help') {
        messages = view.inline('Выберите вид работ, введите имя, один или несколько контактов и при желании комментарий, затем проверьте запрос и нажмите «💾 Сохранить».\n/cancel отменяет только незавершённый диалог.\nМои запросы показывает уже сохранённые запросы.', [[view.button('Главное меню', 'menu')]]);
      } else if (action === 'save') {
        // A committed request survives draft expiry, restart, lost replies and
        // subsequent draft creation. Never reveal a foreign submission key.
        const existing = await previousRequest(tx, arg, ctx.user.id);
        if (existing) messages = view.success(await ownRequest(tx, existing.id, ctx.user.id));
        else {
          check(value, ['preview']);
          if (draft.submissionKey !== arg) throw new UserError(expired);
          const result = await createRequest(tx, ctx.user, draft, this.settings);
          if (result.limited) {
            messages = view.inline(`Сейчас действует ограничение на новые запросы. Повторите не раньше ${view.dateText(new Date(result.retryAt.getTime() + 1000))}. При новых запросах других клиентов время может измениться.`, [
              [view.button('💾 Сохранить', data)], view.cancelRow(draft)
            ]);
          } else {
            messages = view.success(await ownRequest(tx, result.request.id, ctx.user.id)); draft = null; changed = true;
          }
        }
      } else if (action === 'catalog') {
        draft = null; changed = true;
        const { rows: services } = await tx.query('SELECT id,title FROM services WHERE active ORDER BY sort_order,id LIMIT 2');
        if (services.length === 1) {
          messages = [view.clearKeyboard(`Вид работ: ${services[0].title.slice(0, 200)}`), startDraft(services[0])];
        } else {
          messages = [view.clearKeyboard('Каталог видов работ'), await view.catalog(tx, view.pageNumber(arg))];
        }
      } else if (action === 'service' && validId(arg)) {
        messages = await view.serviceView(tx, arg);
      } else if (action === 'pick' && validId(arg)) {
        const { rows: [service] } = await tx.query('SELECT id,title FROM services WHERE id=$1 AND active', [arg]);
        if (!service) throw new UserError('Вид работ больше недоступен. Обновите каталог.');
        messages = startDraft(service);
      } else if (action === 'requests') {
        messages = await view.requestsView(tx, ctx.user.id, view.pageNumber(arg));
      } else if (action === 'request' && validId(arg)) {
        messages = view.requestCard(await ownRequest(tx, arg, ctx.user.id));
      } else if (action === 'catalogEdit') {
        check(arg, ['edit']); messages = await view.catalog(tx, view.pageNumber(value), draft);
      } else if (action === 'serviceEdit' && validId(value)) {
        check(arg, ['edit']); messages = await view.serviceView(tx, value, draft);
      } else if (action === 'pickEdit' && validId(value)) {
        check(arg, ['edit']);
        const { rows: [service] } = await tx.query('SELECT id,title FROM services WHERE id=$1 AND active', [value]);
        if (!service) throw new UserError('Вид работ больше недоступен. Обновите каталог.');
        draft.serviceId = service.id; draft.title = service.title; messages = showPreview();
      } else if (action === 'd') {
        check(arg);
        if (value === 'cancel') {
          draft = null; changed = true; messages = [view.clearKeyboard('Диалог отменён. Запрос не создан.'), view.menu()];
        } else if (value === 'edit' && draft.stage === 'preview') {
          draft.stage = 'edit'; change(); messages = view.editMenu(draft);
        } else if (value === 'name' && draft.stage === 'edit') {
          draft.stage = 'name'; change(); messages = view.namePrompt(draft);
        } else if (value === 'contact' && draft.stage === 'edit') {
          draft.stage = 'contact'; change(); messages = view.contactPrompt(draft);
        } else if (value === 'comment' && draft.stage === 'edit') {
          draft.stage = 'comment'; change(); messages = view.commentPrompt(draft);
        } else if (value === 'service' && draft.stage === 'edit') {
          messages = await view.catalog(tx, 0, draft);
        } else if (value === 'preview' && draft.stage === 'edit') messages = showPreview();
        else throw new UserError(expired);
      } else if (action === 'c') {
        check(arg, ['contact']);
        if (value === 'username') {
          draft.contacts.username = contact('username', ctx.user.username).value; change(); messages = view.contactPrompt(draft);
        } else if (value === 'done') {
          validatedContacts(draft.contacts);
          draft.stage = 'comment'; change(); messages = view.commentPrompt(draft);
        } else if (['phone', 'email'].includes(value)) {
          draft.stage = value; change();
          messages = value === 'phone' ? { text: 'Введите телефон или отправьте свой контакт. /cancel — отмена.',
            reply_markup: { keyboard: [[{ text: 'Отправить мой телефон', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } } :
            view.inline('Введите email.', [view.cancelRow(draft)]);
        } else throw new UserError(expired);
      } else if (action === 'remove') {
        check(arg, ['contact']);
        if (!Object.hasOwn(draft.contacts, value)) throw new UserError(expired);
        delete draft.contacts[value]; change(); messages = view.contactPrompt(draft);
      } else if (action === 'comment') {
        check(arg, ['comment']);
        if (value === 'skip') draft.comment = null;
        else if (value !== 'keep') throw new UserError(expired);
        messages = showPreview();
      } else if (ctx.message && draft) {
        if (draft.stage === 'name') {
          draft.name = clientName(text);
          if (draft.submissionKey) messages = showPreview();
          else { draft.stage = 'contact'; change(); messages = view.contactPrompt(draft); }
        } else if (['phone', 'email'].includes(draft.stage)) {
          const entered = ctx.message.contact ? (draft.stage === 'phone' ? ownContact(ctx.message, ctx.user) : contact('email', '')) : contact(draft.stage, text);
          draft.contacts[entered.type] = entered.value;
          draft.stage = 'contact'; change();
          messages = [view.clearKeyboard('Контакт сохранён в черновике.'), view.contactPrompt(draft)];
        } else if (draft.stage === 'comment') {
          if (typeof text !== 'string') throw new UserError('Отправьте комментарий текстом или нажмите «Пропустить».');
          draft.comment = clientComment(text); messages = showPreview();
        } else throw new UserError('Используйте кнопки текущего шага или /cancel.');
      } else throw new UserError(expired);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      // Validation errors must not commit partially modified in-memory state.
      changed = false;
      messages = view.inline(error.message, [[view.button('Главное меню', 'menu')]]);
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
