import { context, UserError, validId, uuidPattern } from './input.js';
import { enqueueReply } from './queues.js';
import { createRequest, previousRequest, ownRequest } from './requests.js';
import * as view from './views.js';

const expired = 'Кнопка устарела. Выберите услугу в каталоге.';

export class Handlers {
  constructor({ botId, settings }) {
    Object.assign(this, { botId, settings });
  }

  async handle(tx, row) {
    const ctx = context(row.payload);
    if (!ctx) return;
    const data = ctx.callback?.data || '';
    const [action, arg, key] = data.split(':');
    const command = ctx.message?.text?.trim().match(/^\/(start|help|cancel|menu)(?:@\w+)?(?:\s|$)/)?.[1];
    let message;
    try {
      if (['start', 'menu', 'cancel'].includes(command) || ['menu', 'catalog'].includes(action)) {
        message = await view.catalog(tx, action === 'catalog' ? view.pageNumber(arg) : 0);
      } else if (command === 'help' || action === 'help') {
        message = view.inline('Выберите услугу в каталоге. Бот сразу создаст запрос и покажет, кому он назначен.', [[view.button('К каталогу', 'catalog:0')]]);
      } else if (action === 'service' && validId(arg) && uuidPattern.test(key || '')) {
        const result = await createRequest(tx, ctx.user, { serviceId: arg, submissionKey: key }, this.settings);
        if (result.limited) {
          const time = view.dateText(new Date(result.retryAt.getTime() + 1000));
          message = view.inline(`Сейчас действует ограничение на новые запросы. Повторите не раньше ${time}. При новых запросах других клиентов время может измениться.`, [
            [view.button('Повторить отправку', data)], [view.button('К каталогу', 'catalog:0')]
          ]);
        } else {
          message = view.success(await ownRequest(tx, result.request.id, ctx.user.id));
        }
      } else if (action === 'save') {
        // Buttons sent before the one-tap flow can still reopen an existing request.
        const existing = await previousRequest(tx, arg, ctx.user.id);
        if (!existing) throw new UserError(expired);
        message = view.success(await ownRequest(tx, existing.id, ctx.user.id));
      } else if (action === 'requests') {
        message = await view.requestsView(tx, ctx.user.id, view.pageNumber(arg));
      } else if (action === 'request' && validId(arg)) {
        message = view.requestCard(await ownRequest(tx, arg, ctx.user.id));
      } else {
        throw new UserError(expired);
      }
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      message = view.inline(error.message, [[view.button('К каталогу', 'catalog:0')]]);
    }
    await enqueueReply(tx, this.botId, ctx.chat.id, `${row.update_id}:0`, message);
  }
}
