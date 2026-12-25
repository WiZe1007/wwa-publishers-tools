const { randomUUID } = require('node:crypto');

// Only these fixed reasons can be shown or logged. Never expose AI drafts.
const styleReasons = {
  insufficient_details: 'Для ASO Pro Max замало даних. Опишіть основну дію, умови та результат і додайте скріншот процесу.',
  incompatible: 'За оцінкою AI, у стилі ASO Pro Max неможливо точно описати основну механіку або важливі обмеження. Перевірте правила гри у вихідному тексті або виберіть інший стиль.',
  empty: 'AI повернув порожній опис для ASO Pro Max. Спробуйте ще раз або введіть описи вручну.',
  title: 'AI не зберіг повну назву застосунку в обох описах ASO Pro Max. Перевірте назву та повторіть генерацію.',
  terms: 'AI повторив назву або використав заборонені для ASO Pro Max слова. Перевірте назву та вихідний текст.',
  units: 'AI переплутав монети й очки в описі ASO Pro Max. Уточніть, за які дії та в якій кількості їх нараховують.',
  format: 'AI не дотримався формату ASO Pro Max або скопіював речення з джерела. Повторіть генерацію.'
};

const messages = {
  style_conflict: 'Опис не пройшов перевірку ASO Pro Max. Перевірте вихідний текст або виберіть інший стиль. Попередні описи збережено.',
  brand_conflict: 'AI не зберіг точну назву застосунку або додав сторонню назву. Попередні описи не змінено. Спробуйте ще раз.',
  timeout: 'AI не встиг відповісти. Спробуйте пізніше. Ваші дані не змінено.',
  call_budget: 'Ліміт AI-запитів цієї спроби досягнуто. Додаткових автоматичних витрат не буде.',
  invalid_response: 'AI повернув неповну відповідь. Спробуйте ще раз.',
  output_limit: 'Відповідь AI обірвалася через ліміт обсягу. Ваші дані збережено. Спробуйте коротший вихідний опис.',
  configuration: 'AI тимчасово недоступний. Адміністратору потрібно перевірити налаштування сервера.',
  rate_limit: 'AI зараз перевантажений. Зачекайте хвилину та спробуйте ще раз.',
  provider_error: 'Не вдалося отримати відповідь AI. Спробуйте пізніше.'
};
function aiFailure(error) {
  const code = messages[error.code] ? error.code
    : [401, 403, 404].includes(error.status) ? 'configuration'
      : error.status === 429 ? 'rate_limit'
        : error instanceof SyntaxError ? 'invalid_response' : 'provider_error';
  if (code === 'style_conflict' && typeof error.reason === 'string' && Object.hasOwn(styleReasons, error.reason))
    return { code, reason: error.reason, status: 422, error: styleReasons[error.reason] + ' Попередні описи збережено.' };
  return { code, error: messages[code], status: ['brand_conflict', 'style_conflict'].includes(code) ? 422 : code === 'timeout' ? 504
    : code === 'configuration' ? 503 : code === 'rate_limit' ? 429 : 502 };
}

function createAiRequest({ callClaude, timeoutMs = 90000, maxCalls = 2, maxActive = 2 } = {}) {
  let active = 0;
  return (req, res, next) => {
    if (active >= maxActive) return res.status(429).json({ code: 'busy', error: 'Сервіс зайнятий. Спробуйте за хвилину.' });
    active++;
    const started = Date.now(), id = res.getHeader('X-Request-Id') || randomUUID(), controller = new AbortController();
    const timer = setTimeout(() => controller.abort(Object.assign(new Error('AI deadline exceeded'), { code: 'timeout' })), timeoutMs);
    const context = { calls: 0, limit: maxCalls, signal: controller.signal, code: 'ok',
      async run(content, options = {}) {
        if (controller.signal.aborted) throw controller.signal.reason;
        if (context.calls >= maxCalls) throw Object.assign(new Error('AI call budget exceeded'), { code: 'call_budget' });
        context.calls++;
        console.info('AI call started', JSON.stringify({ id, call: context.calls }));
        let onAbort;
        const cancelled = new Promise((resolve, reject) => {
          onAbort = () => reject(controller.signal.reason);
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
          // The race also bounds faulty/mock providers that ignore AbortSignal.
          return await Promise.race([Promise.resolve().then(() => {
            controller.signal.throwIfAborted();
            return callClaude(req)(content, { ...options, signal: controller.signal });
          }), cancelled]);
        } finally { controller.signal.removeEventListener('abort', onAbort); }
      }
    };
    let finished = false;
    function cleanup() {
      if (finished) return;
      finished = true; clearTimeout(timer); active--;
      if (!res.writableFinished) controller.abort(Object.assign(new Error('Client disconnected'), { code: 'disconnected' }));
      // Deliberately exclude descriptions, screenshots, names and credentials.
      console.info('AI request', JSON.stringify({ id, route: req.route?.path, status: res.statusCode,
        code: res.writableFinished ? context.code : 'disconnected', reason: context.reason,
        calls: context.calls, durationMs: Date.now() - started }));
    }
    res.setHeader('X-Request-Id', id);
    res.once('finish', cleanup); res.once('close', cleanup);
    req.ai = context;
    next();
  };
}
module.exports = { createAiRequest, aiFailure };
