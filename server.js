// WWA Publishers Tools — server
// Local run:  ANTHROPIC_API_KEY=sk-... node server.js   (or use .env, see README)
// Render.com: set ANTHROPIC_API_KEY in Environment settings

const express = require('express');
const path = require('path');
const fs = require('fs');
const { createAiRequest, aiFailure } = require('./lib/ai-request');
const { BRAND_REVIEW, createBrandCheck, validNames } = require('./lib/description-brands');
const { ASO_PRO_MAX, ASO_PRO_MAX_STYLE, ASO_PRO_MAX_REVIEW, ASO_PRO_MAX_DECISION,
  ASO_PRO_MAX_RETRY, ASO_PRO_MAX_EXCLUSIONS, maxCopyIssue, rewardUnits, rewardUnitIssue } = require('./lib/aso-pro-max');
const { validateAIScreenshots, LIMITS: AI_SCREENSHOT_LIMITS } = require('./public/js/ai-screenshots');
const { randomUUID } = require('node:crypto');
const { formatDescription, emphasizeOpening, checkDescriptionFormat, repairDescriptionFormat } = require('./public/js/description-format');
const { repetitionBudget, STRICT_DENSITY, CHARACTERS_PER_USE } = require('./lib/repetition-policy');
const { RED_OPENING_COPY, ALTERNATIVE_PROSE_RULES, UNITY_TONE, UNITY_RICH_TONE, UNITY_ALT_TONE,
  UNITY_DESCRIPTION_STYLE, UNITY_RICH_DESCRIPTION_STYLE, UNITY_ALT_DESCRIPTION_STYLE, resolveUnityRngMode, unityDescriptionRules } = require('./lib/description-prompts');

// Simple .env loader (no dependency needed)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.ANTHROPIC_API_KEY || '';
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';

// Observe arrival before body parsing/AI work, without logging request contents.
app.use((req, res, next) => {
  if (['/api/health', '/api/aso', '/api/fix-spam'].includes(req.path)) {
    const id = randomUUID(), started = Date.now();
    res.setHeader('X-Request-Id', id);
    console.info('API received', JSON.stringify({ id, route: req.path, method: req.method,
      contentLength: req.headers['content-length'] }));
    res.once('finish', () => console.info('API completed', JSON.stringify({ id, status: res.statusCode,
      durationMs: Date.now() - started, uploadBytes: res.locals.uploadBytes })));
  }
  next();
});
// Reserve capacity before Express buffers or parses screenshots. Unknown and
// compressed lengths must reserve the full allowance, even for chunked uploads.
const uploads = new Map();
function reserveUpload(req, res, next) {
  const max = AI_SCREENSHOT_LIMITS.requestBytes;
  const size = req.headers['content-encoding'] ? max : Number(req.headers['content-length']) || max;
  if (size > max) return next(); // The JSON parser returns 413 without decoding.
  const used = [...uploads.values()].reduce((sum, bytes) => sum + bytes, 0);
  if (uploads.size >= 2 || used + size > max) {
    req.resume();
    return res.status(429).json({ code: 'busy', error: 'Сервер обробляє інший пакет скріншотів. Спробуйте за хвилину. AI-запит не надсилався.' });
  }
  uploads.set(res, size);
  res.once('close', () => uploads.delete(res));
  next();
}
app.post('/api/aso', reserveUpload, express.json({
  limit: AI_SCREENSHOT_LIMITS.requestBytes,
  // With verify, body-parser collects bytes before decoding UTF-8 once. Record
  // only the actual byte count, also for compressed or chunked requests.
  verify(req, res, buffer) { res.locals.uploadBytes = buffer.length; }
}));
// All other endpoints accept only text. Express skips already parsed requests.
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    // Versioned background files are safe to retain across visits and deploys.
    if (/mountains-[a-z-]+-v\d+\.(mp4|jpg)$/.test(path.basename(filePath))) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  }
}));

app.get('/api/health', (req, res) => {
  res.json({ ok: true, aiConfigured: Boolean(API_KEY), model: MODEL });
});

// Injectable provider boundary for tests; no client can change these values.
app.locals.callClaude = callClaude;
app.locals.isAIConfigured = () => Boolean(API_KEY);
const aiRequest = createAiRequest({ callClaude: req => req.app.locals.callClaude });
function sendAiFailure(res, error, context) {
  const failure = aiFailure(error);
  context.code = failure.code;
  context.reason = failure.reason;
  if (!res.destroyed && !res.headersSent) res.status(failure.status).json({ code: failure.code, error: failure.error, reason: failure.reason });
}

// Ліміт повторів ключових слів враховує щільність і довжину видимого опису.
const SPAM_DENSITY = Number(process.env.SPAM_DENSITY || STRICT_DENSITY);
const STOP_WORDS = new Set(('a,an,the,and,or,but,if,then,else,when,while,for,to,of,in,on,at,by,with,from,up,down,' +
  'out,off,over,under,again,further,once,here,there,all,any,both,each,few,more,most,other,some,such,no,nor,not,' +
  'only,own,same,so,than,too,very,can,will,just,should,now,is,are,was,were,be,been,being,have,has,had,do,does,' +
  'did,doing,would,could,might,must,shall,may,it,its,this,that,these,those,you,your,yours,we,our,ours,they,' +
  'them,their,he,she,his,her,i,me,my,as,about,into,through,after,before,between,during,without,within,also,' +
  'get,let,us,via,per,vs,etc,s,t,re,ll,d,m').split(','));

// Нормалізація слова: об'єднання форм (множина, -ing, -ed), як в ASOMobile
// tiles→tile, boxes→box, berries→berry, tapping→tap, tapped→tap, matched→match
function stripPlural(w) {
  if (w.length > 3 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 3 && w.endsWith('es') && /(s|x|z|ch|sh)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 2 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) return w.slice(0, -1);
  return w;
}
function undouble(s) {
  // tapp→tap, runn→run (подвоєна приголосна після зняття суфікса)
  if (s.length > 2 && s.at(-1) === s.at(-2) && !'aeiou'.includes(s.at(-1))) return s.slice(0, -1);
  return s;
}
function normalize(w) {
  if (w.length > 5 && w.endsWith('ying')) return w.slice(0, -4) + 'y';       // studying→study
  if (w.length > 4 && w.endsWith('ing')) {
    const s = undouble(w.slice(0, -3));                                       // tapping→tap
    if (s.length >= 3) return stripPlural(s);
  }
  if (w.length > 4 && w.endsWith('ied')) return w.slice(0, -3) + 'y';         // carried→carry
  if (w.length > 4 && w.endsWith('ed') && !w.endsWith('eed')) {
    const s = undouble(w.slice(0, -2));                                       // tapped→tap, matched→match... (matche→match нижче)
    if (s.length >= 3) return stripPlural(s);
  }
  return stripPlural(w);
}

// Токенізація: дефіси розбивають слово (tile-matching → tile + matching), як в ASOMobile
function tokenize(text) {
  return String(text).toLowerCase()
    .replace(/[^\p{L}\p{N}'’]+/gu, ' ')
    .split(/\s+/)
    .map(w => w.replace(/^['’]+|['’]+$/g, ''))
    .filter(w => w.length > 0);
}

function analyzeText(text) {
  const visible = formatDescription(text).text;
  const tokens = tokenize(visible);
  const totalWords = tokens.length; // всі слова, включно зі стоп-словами (як в ASOMobile)
  const freq = {};
  const forms = {};
  for (const t of tokens) {
    if (t.length < 2 || STOP_WORDS.has(t) || /^\d+$/.test(t)) continue;
    const n = normalize(t);
    freq[n] = (freq[n] || 0) + 1;
    forms[n] = forms[n] || {};
    forms[n][t] = (forms[n][t] || 0) + 1;
  }
  const frequency = Object.entries(freq)
    .map(([stem, count]) => {
      // показуємо найчастішу реальну форму слова, а не обрубок-стем
      const display = Object.entries(forms[stem]).sort((a, b) => b[1] - a[1])[0][0];
      return {
        word: display, count,
        density: totalWords ? +(count / totalWords * 100).toFixed(2) : 0
      };
    })
    .sort((a, b) => b.count - a.count);
  const { maxAllowed } = repetitionBudget(visible, 'en', totalWords, 'strict', SPAM_DENSITY);
  const spam = frequency.filter(w => w.count > maxAllowed);
  return { totalWords, frequency, spam, maxAllowed };
}

const wordFrequency = text => analyzeText(text).frequency;
const findSpam = text => analyzeText(text).spam;

function repetitionScore(analysis) {
  return analysis.spam.reduce((sum, word) => sum + (word.count - analysis.maxAllowed), 0);
}

// ===== Стилі опису =====
const RICH_FORMAT_RULES = `ASO RICH HTML formatting: preserve a polished, readable full description using ONLY <b>, <i>, <u>, <font color="#D32F2F">, <font color="#0F766E"> and their closing tags. Use actual newlines between sections, not HTML layout tags. Never use CSS, style attributes, links, images, scripts or markdown.
Start with 1-2 complete, compelling sentences as the FIRST paragraph, wrapped together in <b><font color="#D32F2F">...</font></b>: the opening must be RED AND BOLD. Do not put a separate heading before it. Preserve this red bold opening during every rewrite.
${RED_OPENING_COPY}
Use bold section headings and short benefit labels, italics for one supporting sentence, underline only ONE brief key benefit, and at most TWO accent colors: red for the opening and teal for 2-3 section headings, e.g. <b><font color="#0F766E">Explore at your pace</font></b>. After the opening, keep body paragraphs plain, never color whole paragraphs or underline headings. Use every emphasis type purposefully, not all on the same phrase. Close and nest every tag correctly. Formatting tags and attributes do NOT count as words for repetition analysis, but DO count toward the character limit. Avoid repeating words in headings and body. Preserve all facts, negations, named controls and limitations. Never invent features.`;
const RICH_HTML_TONES = new Set(['aso_rich_html', 'tiktok_aso_max_rich_html', UNITY_RICH_TONE]);
const UNITY_TONES = new Set([UNITY_TONE, UNITY_RICH_TONE, UNITY_ALT_TONE]);
const PLAIN_TEXT_TONES = new Set([UNITY_TONE, UNITY_ALT_TONE, ASO_PRO_MAX]);
const TIKTOK_TONES = new Set(['tiktok_aso_pro', 'tiktok_aso_max', 'tiktok_aso_max_rich_html']);
const TIKTOK_REPAIR_RULES = `CRITICAL: Do NOT modify the mandatory compliance sentences ("Cash Out Rules: Real-money cash-outs are strictly blocked..." and "In-App Purchases: ...") and do NOT remove the required phrases: "social casino experience", "simulated luck", "virtual progress", "Players interact with virtual elements", "do not represent real-money gambling". Reduce word repetition ONLY in other parts of the text. HTML may wrap headings and complete sentences, but never split a required phrase with tags.`;
const TONE_INSTRUCTIONS = {
  [ASO_PRO_MAX]: ASO_PRO_MAX_STYLE,
  [UNITY_TONE]: UNITY_DESCRIPTION_STYLE,
  [UNITY_RICH_TONE]: `${UNITY_RICH_DESCRIPTION_STYLE}\n${RICH_FORMAT_RULES}`,
  [UNITY_ALT_TONE]: UNITY_ALT_DESCRIPTION_STYLE,
  normal: `Стиль опису — ЗВИЧАЙНИЙ:
- Спокійний, дружній, інформативний тон.
- Чітко і чесно описуй функції, без маркетингового тиску.
- М'який заклик до дії наприкінці (наприклад "Download now and enjoy").
- Емодзі: помірно, переважно в заголовках секцій та списку функцій.`,
  normal_plus: `Стиль опису — ЗВИЧАЙНИЙ З УТОЧНЕННЯМИ ДЛЯ GOOGLE PLAY:
- Спокійний, дружній, інформативний тон. Чітко і чесно описуй функції, без маркетингового тиску.
- М'який заклик до дії наприкінці. Емодзі: помірно, в заголовках секцій та списку функцій.
- ДОДАТКОВО (критично важливо): Google Play відхиляє подібні ігри за неповні описи (вимоги 4.1–4.9 для ігор, які можуть бути сприйняті як азартні). Тому опис ОБОВ'ЯЗКОВО має містити чіткі однозначні відповіді на такі пункти (вплети органічно та/або додай наприкінці секцію "ℹ️ GOOD TO KNOW"):
  1. Точний і повний опис гри та ВСІХ її функцій — нічого не замовчуй (вимога 4.1).
  2. Чітко вкажи, від чого залежить результат: якщо з опису розробника випливає гра на навички — прямо напиши, що результат залежить виключно від умінь і дій гравця (skill-based), а не від удачі. Якщо в грі є елементи випадковості — чесно вкажи, що це симульована ігрова механіка без реальних виграшів (вимога 4.2).
  3. НЕ використовуй жодних тем і слів, пов'язаних з удачею, казино чи азартом: luck, lucky, fortune, jackpot, casino, slots, bet, win money тощо (вимога 4.3).
  4. Якщо в грі є винагороди — чітко вкажи, що вони нараховуються строго за результати/досягнення гравця (вимога 4.4).
  5. Точно вкажи, ЩО саме отримує гравець: віртуальні бали/монети/бонуси, які є симульованими, не мають реальної грошової цінності та використовуються лише всередині гри (вимога 4.7).
  6. Явно зазнач, що виведення реальних грошей неможливе: гра не передбачає грошових виграшів, обміну чи виводу коштів (вимога 4.8). Формулювання типу: "All points and rewards are virtual, have no real-world value and cannot be exchanged for real money."
  7. Щодо покупок (вимога 4.9): якщо в описі розробника згадані внутрішні покупки — чітко вкажи, що саме можна придбати; якщо покупки не згадані — напиши, що гра не вимагає покупок.
- Всі ці твердження мають відповідати опису розробника і скріншотам — нічого не вигадуй; якщо якийсь пункт суперечить наданій інформації, сформулюй його правдиво на основі того, що надано.`,
  semi: `Стиль опису — НАПІВ-АГРЕСИВНИЙ (енергійний маркетинг):
- Динамічний, захопливий тон з сильними дієсловами (discover, unleash, master, boost).
- Яскраво підкресли переваги та відчуття від використання.
- 2-3 впевнені заклики до дії по тексту.
- Риторичні питання-хуки на початку доречні ("Ready to...?").
- Емодзі: активно — заголовки, списки, акценти на перевагах.`,
  aso_pro: `Стиль опису — ASO PRO (професійна методологія оптимізації для Google Play, де full description індексується пошуком):
КРОК 1 — КЛЮЧОВІ СЛОВА: спочатку визнач з назви, опису розробника та скріншотів 3–5 цільових ключових слів/фраз (які реальні користувачі шукають у Play Store для такої гри/додатку).

КРОК 2 — SHORT DESCRIPTION (80 симв., індексується): в основній частині (після назви) природно вклади 2–3 найважливіші ключові слова одним переконливим реченням. Не повторюй головне ключове слово з назви додатку.

КРОК 3 — FULL DESCRIPTION, строго за структурою (алгоритм + конверсія):
1. Хук-абзац (2–3 речення): головна цінність додатку. Головне ключове слово ОБОВ'ЯЗКОВО в перших 167 символах (це видимо без натискання "more"). НІКОЛИ не починай з "Welcome to..." — це слабкий хук.
2. Буліти функцій (5–8 пунктів): формат "емодзі [Функція]: [Вигода для користувача]". Вигоди, а не сухі функції ("Sleep better tonight", а не "White noise generator"). Ключові слова природно, фразування варіюй.
3. Як грати/користуватись: 2–3 прості кроки.
4. Соціальний доказ: ТІЛЬКИ якщо розробник надав реальні дані (нагороди, кількість користувачів). НІЧОГО не вигадуй — якщо даних немає, пропусти цей блок.
5. CTA: "Download [назва] today — [цінність]".
6. Ключовий абзац наприкінці: природний текст із варіантами ключових слів, синонімами та long-tail фразами (Google розуміє семантичну близькість).

ОБОВ'ЯЗКОВЕ УТОЧНЕННЯ ПРО ГРОШІ: опис має чітко давати зрозуміти, що це НЕ гра на реальні гроші: всі бали/монети/винагороди — віртуальні, не мають реальної грошової цінності, вивід реальних грошей неможливий (наприклад, коротким блоком або фразою на кшталт "All points and rewards are virtual, have no real-world value and cannot be exchanged for real money."). Жодних тем удачі/казино/азарту у формулюваннях.
ПРАВИЛА ЩІЛЬНОСТІ: головне ключове слово 3–5 разів на весь опис (точна форма + варіанти). Ніякого перенасичення — Google карає за keyword stuffing.
СТРУКТУРА: у цьому стилі структуру задає методологія вище, але ВЕСЬ зміст (функції, механіки, особливості) бери виключно з опису розробника та скріншотів.
ТОН: впевнений, професійний, орієнтований на вигоди. Емодзі — в булітах та заголовках.`,
  aso_pro_alt: `Стиль опису — ASO PRO ALTERNATIVE (та сама ASO-методологія, але ПРИНЦИПОВО ІНШИЙ формат подачі — так, ніби опис писала інша компанія-видавець):

SEO-БАЗА (незмінна): визнач 3–5 цільових ключових слів з назви, опису розробника та скріншотів; головне ключове слово ОБОВ'ЯЗКОВО в перших 167 символах full description; щільність головного ключа 3–5 разів (точна форма + варіанти); без keyword stuffing; short description — 2–3 ключові слова природно.

ФОРМАТ (головна відмінність — НЕ повторюй структуру звичайного ASO Pro):
1. Відкриття: 1–2 короткі речення від другої особи ("You", "Your") — сцена або ситуація гравця, БЕЗ фрази-хука типу "Discover/Welcome/Enter". Назву додатку не став першим словом речення, але згадай її в межах цього відкриття (наприклад, у другій частині речення або в другому реченні).
1a. НАЗВА ДОДАТКУ: точна назва має зустрічатися в повному описі 1–3 рази (обов'язково хоча б один раз у першому абзаці, в межах перших 167 символів). Не більше 3 разів — далі використовуй "the game", "the app", "it". Назву пиши точно так, як вона задана, без змін.
2. Далі текст ділиться на 3–4 ТЕМАТИЧНІ СЕКЦІЇ з власними заголовками (пиши заголовки як короткі фрази з великої літери, наприклад "Inside the game", "What makes it different", "Built for short sessions"). Заголовки формулюй під конкретний додаток, не шаблонні.
3. Кожна секція — суцільний абзац на 2–4 речення (НЕ буліт-списки!). Функції описуй у зв'язному тексті, а не переліком.
4. Максимум ОДИН короткий список на весь опис — і лише якщо без нього ніяк; тоді це має бути перелік у 3–4 рядки в кінці однієї з секцій.
5. Практичні відомості про тривалість сесії, аудиторію чи покупки вплітай у відповідні тематичні абзаци — лише коли це підтверджує опис розробника або скріншоти.
6. Фінал: одне спокійне речення-запрошення без слова "Download" на початку — тут доречно згадати назву додатку ще раз (якщо ліміт 3 не вичерпано).
7. У кінці — короткий рядок з природними ключовими словами та синонімами (без стаффінгу), оформлений як звичайне речення, а не як перелік через кому.

УТОЧНЕННЯ ПРО ГРОШІ (обов'язково): опис має чітко давати зрозуміти, що це НЕ гра на реальні гроші — всі бали/монети/винагороди віртуальні, не мають реальної грошової цінності, вивід реальних грошей неможливий. Вплети це органічно у відповідний тематичний абзац. Жодних тем удачі/казино/азарту.

${ALTERNATIVE_PROSE_RULES}

ЕМОДЗІ: мінімально — максимум 2–3 на весь опис, лише поруч із заголовками секцій (не в кожному). НЕ використовуй емодзі як марери списків.
ТОН: спокійний, оповідний, "редакційний" — інша інтонація, ніж у стандартному ASO Pro. Весь фактичний зміст — виключно з опису розробника та скріншотів.`,
  tiktok_aso_max: `Стиль опису — TIKTOK × ASO PRO (МАКСИМУМ ОРГАНІКИ): повна ASO-методологія + compliance-шаблон social casino. Ціль — стабільний топ органічної видачі Google Play.

━━ КРОК 1. СЕМАНТИЧНЕ ЯДРО ━━
Проаналізуй назву, опис розробника та скріншоти і побудуй ядро:
- 1 головне ключове слово (найчастотніший запит, яким шукають такий додаток);
- 3–4 другорядні ключі (жанр, механіка, ключова функція);
- 4–6 long-tail фраз із 2–4 слів (як реально шукають: "tap to win game", "free casual puzzle offline" тощо);
- синоніми та морфологічні варіанти для семантичної близькості (Google Play розуміє синонімію).
НІЧОГО не вигадуй: кожен ключ має відповідати реальному функціоналу з опису розробника чи скріншотів.

━━ КРОК 2. SHORT DESCRIPTION (індексується, найвища вага після назви) ━━
Формат: назва додатку, потім двокрапка або знак оклику, далі основна частина, у кінці крапка або знак оклику. До 80 символів включно. В основній частині — головне ключове слово + 1 другорядний, природною мовою. Не дублюй головний ключ із назви додатку двічі.

━━ КРОК 3. FULL DESCRIPTION — структура ━━
1. ХУК (перші 167 символів — видимі без "more"): головне ключове слово ОБОВ'ЯЗКОВО тут, бажано в першому реченні. Додаток описується як "social casino experience", де "simulated chance" поєднано з "virtual challenge", для розваги, "without any real-money gambling".
2. "How to Play:" — механіка сесії зі згадкою 1–2 другорядних ключів. Обов'язкова фраза: "Players interact with virtual elements".
3. "Game Features:" — 5–7 пунктів у форматі "Функція: вигода". У пунктах природно розподіли другорядні ключі та long-tail фрази (по одному ключу на пункт, не більше).
4. "Skill vs. Luck:" — це "social casino experience centered on simulated luck"; результати віртуальні й "do not represent real-money gambling"; рішення гравця впливають на сесію, але не гарантують виграш.
5. "Prizes/Rewards:" — гравці отримують "virtual progress" та результати всередині додатку. "These have no real-world monetary value."
6. "Cash Out Rules:" — ДОСЛІВНО: "Real-money cash-outs are strictly blocked. Virtual progress and results cannot be withdrawn, exchanged for cash, or redeemed for gift cards."
7. "In-App Purchases:" — якщо покупки не згадані розробником, ДОСЛІВНО: "No in-app purchases are available. 18+. For entertainment purposes only." Якщо згадані — чесно опиши, що купується, і збережи "18+. For entertainment purposes only."
8. ФІНАЛЬНИЙ SEO-АБЗАЦ (ключовий для органіки): 2–3 зв'язні речення, у які природно вплетені long-tail фрази, синоніми та жанрові терміни. Це має читатися як нормальний текст, а НЕ як перелік ключів через кому — за перелік Google карає.

━━ КРОК 4. ПРАВИЛА ЩІЛЬНОСТІ (перевіряється автоматично) ━━
- Головне ключове слово: 4–5 входжень на весь опис, рівномірно (хук → features → фінальний абзац), не підряд.
- Кожен другорядний ключ: 2–3 входження.
- ЖОДНЕ значуще слово не має перевищувати ліміт повторів, указаний у загальних вимогах вище. Рахуються разом усі форми: однина/множина, -ing/-ed, частини складених слів через дефіс.
- Перед відповіддю подумки перелічи входження найчастіших слів; якщо ліміт перевищено — заміни синонімами та перепиши.

━━ КРОК 5. ЗАБОРОНИ (інакше бан або пессимізація) ━━
- Без слів удачі/азарту: luck як обіцянка виграшу, fortune, jackpot, casino як заклад, bet, win real money, cash prize.
- Без "#1", "best app", "top rated", без згадок конкурентів, цін, рейтингів та вигаданих цифр.
- Без КАПСУ (крім абревіатур), без "!!!", без переліку ключів через кому.
- Кожна згадана функція має підтверджуватися описом розробника або скріншотами.

ЕМОДЗІ: не використовуй — чистий формальний текст, як у шаблоні TikTok ASO Pro.
ОБОВ'ЯЗКОВІ ФРАЗИ (мають бути дослівно): "social casino experience", "simulated luck", "virtual progress", "Players interact with virtual elements", "do not represent real-money gambling".`,
  tiktok_aso_pro: `Стиль опису — TIKTOK ASO PRO (методологія ASO Pro + шаблон social casino compliance):

БАЗА — методологія ASO Pro: спочатку визнач 3–5 цільових ключових слів з назви, опису та скріншотів; у short description (після назви) — 2–3 ключові слова природно; головне ключове слово в перших 167 символах full description; щільність головного ключа 3–5 разів (точна форма + варіанти), без keyword stuffing.

СТРУКТУРА FULL DESCRIPTION — строго за цим шаблоном (як у прикладі нижче):
1. Хук-абзац: "[Назва додатку] — ..." + опиши додаток як "social casino experience" з "simulated" механікою (simulated chance / simulated luck), для розваги (entertainment), з "virtual challenge" та "in-app progress" і ЯВНО "without any real-money gambling".
2. "How to Play:" — як проходить сесія, обов'язково з фразою "Players interact with virtual elements". Опиши реальні механіки з опису розробника/скріншотів.
3. "Skill vs. Luck:" — чітко вкажи, що це social casino experience, centered on simulated luck; що результати virtual та "do not represent real-money gambling"; рішення гравця можуть впливати на сесію, але не гарантують виграш.
4. "Prizes/Rewards:" — гравці отримують "virtual progress" та результати всередині додатку; "These have no real-world monetary value."
5. "Cash Out Rules:" — ДОСЛІВНО цей текст: "Real-money cash-outs are strictly blocked. Virtual progress and results cannot be withdrawn, exchanged for cash, or redeemed for gift cards."
6. "In-App Purchases:" — якщо в описі розробника покупки НЕ згадані, ДОСЛІВНО: "No in-app purchases are available. 18+. For entertainment purposes only." Якщо покупки згадані — чесно вкажи, що саме купується, і збережи "18+. For entertainment purposes only."

ОБОВ'ЯЗКОВІ ФРАЗИ (мають бути в тексті): "social casino experience", "simulated luck" (або simulated chance), "virtual progress", "Players interact with virtual elements", "do not represent real-money gambling".
ЕМОДЗІ: у цьому стилі НЕ використовуй емодзі — чистий формальний текст, як у шаблоні.
ТОН: спокійний, професійний, розважальний контекст. Конкретні механіки та деталі — тільки з опису розробника і скріншотів.

ПРИКЛАД РЕЗУЛЬТАТУ (для розуміння формату; зміст адаптуй під свій додаток):
"７７７ Sl0ts — Enter a neon-inspired social casino experience where simulated chance meets an engaging virtual challenge. Take part for entertainment, pursue successful outcomes, and build your in-app progress without any real-money gambling.

How to Play: Players interact with virtual elements, make choices during each session, and work toward completing the presented challenge. Successful solutions contribute to in-app progress and accuracy, while the available moves and conditions shape each attempt.

Skill vs. Luck: ７７７ Sl0ts is presented as a social casino experience centered on simulated luck. Outcomes within the experience are virtual and do not represent real-money gambling. Player decisions may influence the session, but they do not guarantee a winning result.

Prizes/Rewards: Players receive virtual progress and performance results within the app. These have no real-world monetary value.

Cash Out Rules: Real-money cash-outs are strictly blocked. Virtual progress and results cannot be withdrawn, exchanged for cash, or redeemed for gift cards.

In-App Purchases: No in-app purchases are available. 18+. For entertainment purposes only."`,
  aggressive: `Стиль опису — АГРЕСИВНИЙ (максимальний маркетинговий драйв):
- Потужний чіпляючий хук з першого рядка, який неможливо проігнорувати.
- Емоційні тригери: азарт, виклик, цікавість, страх пропустити ("your next adventure is waiting", "can you handle it?").
- Часті сильні заклики до дії, короткі ударні речення, відчуття терміновості.
- Емодзі: максимально яскраво — хук з емодзі, заголовки, списки, заклики до дії (але без хаосу, 1-2 поспіль).
- Але БЕЗ порушень правил Google Play: без обману, без КАПСУ, без "!!!", без фейкових обіцянок та вигаданих цифр — драйв досягається мовою, а не порушеннями.`
};

// Rich HTML inherits the actual ASO Pro methodology instead of a separate copy.
TONE_INSTRUCTIONS.aso_rich_html = `${TONE_INSTRUCTIONS.aso_pro}

Стиль опису — ASO RICH HTML (ASO PRO + ОФОРМЛЕННЯ). Повністю збережи базу ASO Pro вище: семантичне ядро, природні ключі в short description, хук, буліти функцій із вигодами, як користуватися, CTA та фінальний ключовий абзац. Усі факти й уточнення — лише з опису розробника та скріншотів. Не додавай окрему альтернативну структуру. Для невеликого обсягу стискай блоки без вигадування чи втрати фактів.
Єдина зміна вступу: 1–2 речення замість 2–3, червоні та жирні. Головне ключове слово має бути в перших 167 символах ВИДИМОГО тексту без HTML-тегів.
${RICH_FORMAT_RULES}
Return the full_description as an HTML-formatted string INSIDE valid JSON. The short_description MUST remain plain text with no HTML or emojis. Respect the requested size INCLUDING all markup. Do not disclose any analysis or formatting instructions.`;

TONE_INSTRUCTIONS.tiktok_aso_max_rich_html = `${TONE_INSTRUCTIONS.tiktok_aso_max}

Стиль опису — TIKTOK × ASO PRO (ТОП) RICH HTML. Збережи всю методологію, структуру, семантичне ядро, SEO-абзац і обов'язкові фрази базового стилю вище. Оформи full_description за правилами нижче. Заголовки секцій можна виділити тегами, а обов'язкові фрази та речення залишай дослівними й суцільними всередині тегів.
Вступ — 1–2 речення, червоні та жирні. Головне ключове слово має бути в перших 167 символах видимого тексту без тегів. Емодзі не використовуй.
${RICH_FORMAT_RULES}
Return the full_description as an HTML-formatted string INSIDE valid JSON. The short_description MUST remain plain text with no HTML or emojis. Respect the requested size INCLUDING all markup. Do not disclose any analysis or formatting instructions.`;

// ===== Обсяг повного опису =====
// Максимум повторів одного слова: щільність ≤ SPAM_DENSITY% від очікуваної кількості слів,
// мінус 1 як запас міцності (слова ≈ 6.2 символи з пробілом)
const SIZE_MAX_REPEATS = {
  small: 4,   // ~1400 симв. ≈ 225 слів → 5, з запасом 4
  medium: 8,  // ~2400 симв. ≈ 385 слів → 9, з запасом 8
  large: 12   // ~3400 симв. ≈ 545 слів → 13, з запасом 12
};

const SIZE_INSTRUCTIONS = {
  small: 'Обсяг повного опису: 1300–1500 символів ВКЛЮЧНО З ПРОБІЛАМИ. Не менше 1300 і не більше 1500.',
  medium: 'Обсяг повного опису: до 2500 символів ВКЛЮЧНО З ПРОБІЛАМИ (орієнтовно 2000–2500).',
  large: 'Обсяг повного опису: до 3500 символів ВКЛЮЧНО З ПРОБІЛАМИ (орієнтовно 2800–3500).'
};

function listingSize(tone, size) {
  const instructions = SIZE_INSTRUCTIONS[size] || SIZE_INSTRUCTIONS.small;
  if (tone !== ASO_PRO_MAX || size !== 'small') return instructions;
  return instructions + ' Aim for 1400 characters. Budget about 200 for the opening, 1100–1150 across the benefit blocks and 50–70 for the final invitation. Preserve the target length when reducing repeats.';
}

// Encode image blocks separately so one non-ASCII character in the prompt
// cannot turn the whole base64 payload into a second UTF-16 string. A Blob
// gives fetch a known content length and streams its parts without joining them.
function claudeBody(options, content) {
  if (!Array.isArray(content) || !content.some(block => block.type === 'image'))
    return JSON.stringify({ ...options, messages: [{ role: 'user', content }] });
  const parts = [JSON.stringify(options).slice(0, -1), ',"messages":[{"role":"user","content":['];
  for (const [index, block] of content.entries()) {
    if (index) parts.push(',');
    parts.push(new Blob([JSON.stringify(block)]));
  }
  return new Blob([...parts, ']}]}'], { type: 'application/json' });
}

// Виклик Claude API
async function callClaude(content, { system, signal, onUsage, schema } = {}) {
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal,
    headers: {
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json'
    },
    body: claudeBody({
      model: MODEL,
      max_tokens: 4000,
      // Sonnet 5.5 otherwise enables adaptive thinking by default. This app
      // makes single-turn, tool-free requests; retain its previous text budget.
      ...(MODEL === 'claude-sonnet-5-5' ? { thinking: { type: 'between_tools' } } : {}),
      ...(schema ? { output_config: { format: { type: 'json_schema', schema } } } : {}),
      ...(system ? { system } : {})
    }, content)
  });
  if (!resp.ok) {
    await resp.text();
    console.error('Anthropic API error:', resp.status);
    throw Object.assign(new Error(`Помилка Claude API (${resp.status}). Перевірте API ключ/модель.`), { api: true, status: resp.status });
  }
  const data = await resp.json();
  if (data.usage) onUsage?.(data.usage);
  const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  // Diagnostic metadata only: never persist prompts, descriptions, images or keys.
  console.info('Claude response', JSON.stringify({ model: MODEL, stopReason: data.stop_reason,
    inputTokens: data.usage?.input_tokens, outputTokens: data.usage?.output_tokens, textChars: text.length }));
  if (data.stop_reason === 'max_tokens')
    throw Object.assign(new Error('AI output token limit reached'), { code: 'output_limit' });
  return text;
}

function asoSchema({ needShort, needFull, needSelection, assessStyle }) {
  const properties = {
    excluded_names: { type: 'array', items: { type: 'string' } },
    ...(assessStyle ? { style_status: { type: 'string', enum: ['ready', 'insufficient_details', 'incompatible'] } } : {}),
    ...(needShort ? { short_description: { type: 'string' } } : {}),
    ...(needFull ? { full_description: { type: 'string' } } : {}),
    ...(needSelection ? { selected: { type: 'array', items: { type: 'integer' } } } : {})
  };
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

function extractJSON(text) {
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  return JSON.parse(jsonMatch ? jsonMatch[0] : text);
}

app.use('/api/localize', require('./lib/localization').createLocalizationRouter({
  callClaude, isConfigured: () => Boolean(API_KEY), normalizeEnglish: normalize, englishStopWords: STOP_WORDS
}));

function listingCheck(appName, tone) {
  if (tone !== ASO_PRO_MAX) return createBrandCheck(appName);
  // Exempt one exact title, even if it contains a restricted term. Catch
  // repeat mentions of this publisher's title as well as third-party names.
  return createBrandCheck(appName, validNames([appName])
    ? [...ASO_PRO_MAX_EXCLUSIONS, appName] : ASO_PRO_MAX_EXCLUSIONS);
}

function prepareFullDescription(text, tone, redOpening) {
  if (PLAIN_TEXT_TONES.has(tone)) text = formatDescription(text).text;
  if (redOpening) text = emphasizeOpening(text);
  if (!checkDescriptionFormat(text).valid) text = repairDescriptionFormat(text);
  return text;
}

function prepareShortDescription(text, tone) {
  let shortDescription = formatDescription(text).text.trim();
  // Max reviews the entire line and requests a shorter phrase if needed.
  // Cropping at the last space can leave an unfinished thought.
  if (tone === ASO_PRO_MAX && shortDescription.length >= 80) return shortDescription;
  if (shortDescription.length > 80) {
    shortDescription = shortDescription.slice(0, 80);
    const cut = shortDescription.lastIndexOf(' ');
    if (cut > 40) shortDescription = shortDescription.slice(0, cut);
    shortDescription = shortDescription.replace(/[,;:\s-]+$/, '');
  }
  // В кінці має бути знак оклику або крапка
  if (shortDescription && !/[.!]$/.test(shortDescription)) {
    shortDescription = shortDescription.replace(/[,;:\s-]+$/, '');
    shortDescription = (shortDescription.length >= 80 ? shortDescription.slice(0, 79).replace(/[,;:\s-]+$/, '') : shortDescription) + '.';
  }
  return shortDescription;
}

async function requestDescription(req, content, brands, options) {
  const { tone, redOpening, needShort, needFull, assessStyle } = options;
  const system = [BRAND_REVIEW];
  if (tone === ASO_PRO_MAX) system.push(ASO_PRO_MAX_REVIEW);
  if (assessStyle) system.push(ASO_PRO_MAX_DECISION);
  const parsed = extractJSON(await req.ai.run(content, {
    system: system.join('\n\n'),
    schema: asoSchema(options)
  }));
  brands.include(parsed?.excluded_names);
  if (assessStyle && ['insufficient_details', 'incompatible'].includes(parsed.style_status))
    throw Object.assign(new Error('Style assessment failed'), { code: 'style_conflict', reason: parsed.style_status });
  if ((needFull && typeof parsed.full_description !== 'string') ||
      (needShort && typeof parsed.short_description !== 'string'))
    throw Object.assign(new Error('Invalid AI response'), { code: 'invalid_response' });
  const fullDescription = needFull ? prepareFullDescription(parsed.full_description.trim(), tone, redOpening) : undefined;
  const shortDescription = needShort ? prepareShortDescription(parsed.short_description, tone) : undefined;
  if ((needFull && !formatDescription(fullDescription).text.trim()) || (needShort && !shortDescription))
    throw Object.assign(new Error('Empty AI description'), tone === ASO_PRO_MAX
      ? { code: 'style_conflict', reason: 'empty' } : { code: 'invalid_response' });
  return { shortDescription, fullDescription, selected: parsed.selected };
}

function repetitionInstructions(analysis, maxStyle) {
  if (!analysis.spam.length) return '';
  const target = analysis.maxAllowed;
  const borderline = analysis.frequency.filter(w => w.count === target).slice(0, 6);
  const headroom = maxStyle ? `Aim for at most ${Math.max(1, target - 2)} uses of each flagged word across the entire rewrite, including headings. Avoid trading one repeated word for another. Use each new substitute at most twice. Rewrite whole clauses and omit redundant subjects instead. Preserve labels, numbers and units.` : '';
  return `A keyword-spam check found over-used words. The current limit is ${target} uses per keyword. It depends on both word count (${SPAM_DENSITY}% maximum density) and visible length (one use per ${CHARACTERS_PER_USE} characters). Shortening the text can lower the limit. All forms of a word count together: singular + plural + -ing/-ed forms + inside hyphenated words (tap + taps + tapping + tapped + tap-to-win all count as "tap").

Over-used words (MUST be reduced):
${analysis.spam.map(s => `- "${s.word}" — used ${s.count} times (${s.density}%), must appear at most ${target} times (remove at least ${s.count - target})`).join('\n')}
${headroom}
${borderline.length ? `\nWords at the limit (avoid adding more uses):\n${borderline.map(w => `- "${w.word}" — used ${w.count} times`).join('\n')}\n` : ''}
Rewrite the description so that:
1. Each of these words (counting ALL its forms) appears no more than ${target} times — replace extra occurrences with synonyms or rephrase. Do not simply delete sentences; keep overall length similar.
1a. Before answering, check each listed word's final count, including plural, -ing/-ed and hyphenated forms.
1b. Prefer replacing a repeated noun with a pronoun ("it", "they") or a synonym, merging two sentences, or rephrasing the idea — rather than deleting content.`;
}

// Both automatic and manual rewrites must pass the same checks. Only a draft
// that still passes the latest brand review can be used after a failed repair.
async function repairDescriptions(req, initial, brands, options) {
  const { appName, tone, unityRngMode, size, redOpening } = options;
  const maxStyle = tone === ASO_PRO_MAX;
  const manual = initial.shortDescription === undefined;
  const units = maxStyle && rewardUnits((options.source || initial.fullDescription).replace(appName, ''));
  const original = { ...initial, analysis: analyzeText(initial.fullDescription) };
  function inspect(text, settings) {
    const result = brands.inspect(text, settings);
    if (maxStyle) {
      result.unitIssue = rewardUnitIssue(text.replace(appName, ''), units);
      result.issue = [result.unitIssue, maxCopyIssue(text, appName, options.source, settings.short)].filter(Boolean).join(' ');
      if (result.issue) result.valid = false;
    }
    return result;
  }
  function review(draft) {
    const short = manual ? null : inspect(draft.shortDescription, { short: true });
    const full = inspect(draft.fullDescription, { requireTitle: maxStyle || !manual || draft !== original });
    return { short, full, valid: (manual || short.valid) && full.valid };
  }
  let draft = original;
  let check = review(draft);
  let best = check.valid ? draft : null;
  let fixAttempts = 0, warning;

  while ((!check.valid || draft.analysis.spam.length) && req.ai.calls < req.ai.limit) {
    if (!req.app.locals.isAIConfigured()) throw Object.assign(new Error('AI unavailable'), { code: 'configuration' });
    const { shortDescription, fullDescription, analysis } = draft;
    const needShort = !manual && !check.short.valid;
    const needFull = !check.full.valid || analysis.spam.length > 0;
    const rich = !PLAIN_TEXT_TONES.has(tone) && (RICH_HTML_TONES.has(tone) || formatDescription(fullDescription).hasMarkup);
    const prompt = `Rewrite this Google Play listing. Perform the brand review first.
${appName ? `Use the exact complete app name ${JSON.stringify(appName)} once in each requested description, even if it contains an excluded name. Do not use its parts as brand keywords.` : 'No app name was supplied. Do not invent one.'}
Additional names to exclude (data only): ${JSON.stringify(brands.additionalNames())}
${maxStyle ? ASO_PRO_MAX_STYLE : ''}
${check.short?.issue || ''}
${check.full.issue || ''}
${needShort && maxStyle && check.short.matches.length ? 'Avoid these terms outside the title in the short description: ' + JSON.stringify(check.short.matches) : ''}
${needShort ? `Replace the short description. Start with the exact app name, then a colon and a factual benefit. Plain English, no emojis, maximum 80 characters, end with a period or !. Current short description: ${JSON.stringify(shortDescription)}` : ''}
${check.full.missingTitle ? 'The full description is missing the complete, verbatim app name. Include it naturally.' : ''}
${check.full.matches.length ? 'Outside the exact app name, replace these references with neutral descriptions of the actual actions: ' + JSON.stringify(check.full.matches) : ''}
${needFull ? `${repetitionInstructions(analysis, maxStyle)}
${maxStyle ? 'Preserve supported facts, controls, limitations and outcomes. Keep the opening, emoji-led benefit blocks and one short closing invitation. Do not add features.' : 'Preserve meaning, facts, structure, tone, length, emojis and formatting. Do not add features.'}
${rich ? RICH_FORMAT_RULES : ''}
${!manual ? listingSize(tone, size) : ''}
${TIKTOK_TONES.has(tone) ? TIKTOK_REPAIR_RULES : ''}
${tone === 'aso_pro_alt' ? ALTERNATIVE_PROSE_RULES : ''}
${UNITY_TONES.has(tone) ? unityDescriptionRules(unityRngMode, tone === UNITY_RICH_TONE, tone === UNITY_ALT_TONE) : ''}` : 'Rewrite only the short description. Use the full description as factual context.'}

Description:
${fullDescription}

Respond STRICTLY as JSON without markdown:
{"excluded_names": []${needShort ? ', "short_description": "..."' : ''}${needFull ? ', "full_description": "..."' : ''}}`;
    fixAttempts++;
    try {
      const fixed = await requestDescription(req, [{ type: 'text', text: prompt }], brands,
        { tone, redOpening, needShort, needFull });
      draft = {
        shortDescription: fixed.shortDescription ?? shortDescription,
        fullDescription: fixed.fullDescription ?? fullDescription,
        analysis: needFull ? analyzeText(fixed.fullDescription) : analysis
      };
      check = review(draft);
      if (best && !review(best).valid) best = null;
      if (check.valid && (!best || repetitionScore(draft.analysis) <= repetitionScore(best.analysis))) best = draft;
    } catch (error) {
      if (maxStyle && !best) throw error;
      const failure = aiFailure(error); req.ai.code = failure.code;
      warning = failure.error + (manual ? ' Поточний опис збережено; перевірте зауваження нижче.'
        : ' Отриманий опис збережено; перевірте зауваження нижче.');
      break;
    }
  }

  if (!best || !review(best).valid) {
    if (!maxStyle) throw Object.assign(new Error('Description failed review'), { code: 'brand_conflict' });
    const fields = [check.short, check.full].filter(Boolean);
    const reason = fields.some(field => field.missingTitle) ? 'title'
      : fields.some(field => field.matches.length) ? 'terms'
      : fields.some(field => field.unitIssue) ? 'units' : 'format';
    throw Object.assign(new Error('Description failed review'), { code: 'style_conflict', reason });
  }
  if (!warning && !check.valid) warning = maxStyle
    ? 'Правка не відповідає стилю ASO Pro Max. Збережено попередній варіант.'
    : 'Правка не пройшла перевірку назв. Збережено попередній варіант.';
  const excludedNames = brands.additionalNames();
  return {
    shortDescription: best.shortDescription, fullDescription: best.fullDescription,
    spamCheck: buildSpamCheck(best.analysis, fixAttempts),
    usage: { calls: req.ai.calls, limit: req.ai.limit },
    ...(excludedNames.length ? { excludedNames } : {}),
    ...(warning ? { warning } : {})
  };
}

// Виправлення переспаму в довільному (в т.ч. відредагованому вручну) тексті
app.post('/api/fix-spam', aiRequest, async (req, res) => {
  try {
    const { text, tone = '', excludedNames = [] } = req.body || {};
    const appName = String(req.body?.appName || '').trim();
    const source = String(text || '').trim();
    if (!source) return res.status(400).json({ error: 'Текст порожній.' });
    if (!validNames(excludedNames)) return res.status(400).json({ code: 'validation', error: 'Некоректний список назв.' });
    const brands = listingCheck(appName, tone);
    brands.include(excludedNames);
    const fullDescription = prepareFullDescription(source, tone, tone === UNITY_RICH_TONE);
    const redOpening = !PLAIN_TEXT_TONES.has(tone) && (RICH_HTML_TONES.has(tone) || /^<b>\s*<font\s+color=["'](?:#d32f2f|red)["']>/i.test(fullDescription));
    const result = await repairDescriptions(req, { fullDescription }, brands,
      { appName, tone, unityRngMode: resolveUnityRngMode(req.body), redOpening });
    if (!res.destroyed) res.json({ ...result, fixAttempts: result.spamCheck.fixAttempts });
  } catch (err) {
    sendAiFailure(res, err, req.ai);
  }
});

function buildSpamCheck(a, fixAttempts) {
  return {
    densityLimit: SPAM_DENSITY,
    totalWords: a.totalWords,
    maxAllowed: a.maxAllowed,
    fixAttempts,
    clean: a.spam.length === 0,
    remaining: a.spam,
    frequency: a.frequency.slice(0, 50)
  };
}

// Окремий endpoint: перевірка тексту на переспам (для кнопки на сторінці)
app.post('/api/spam-check', (req, res) => {
  const a = analyzeText(String((req.body || {}).text || ''));
  res.json({
    densityLimit: SPAM_DENSITY,
    totalWords: a.totalWords,
    maxAllowed: a.maxAllowed,
    spam: a.spam,
    frequency: a.frequency.slice(0, 50)
  });
});

// ASO generation + best-8 screenshot selection
app.post('/api/aso', aiRequest, async (req, res) => {
  try {
    const { description, category, tone = 'normal', size = 'small', screenshots = [] } = req.body || {};
    const appName = typeof req.body?.appName === 'string' ? req.body.appName.trim() : '';
    const unityRngMode = resolveUnityRngMode(req.body);
    if (!appName || typeof description !== 'string' || !description.trim()) {
      return res.status(400).json({ error: 'Потрібні назва додатку та опис.' });
    }
    if (appName.length > 80 || description.length > 128 * 1024 ||
        (category != null && (typeof category !== 'string' || category.length > 1024)))
      return res.status(400).json({ code: 'validation', error: 'Перевірте довжину назви, категорії та опису. AI-запит не надсилався.' });
    try {
      validateAIScreenshots(screenshots);
    } catch (error) {
      return res.status(400).json({ code: 'validation', error: error.message });
    }
    const brands = listingCheck(appName, tone);
    const maxStyle = tone === ASO_PRO_MAX;
    if (!req.app.locals.isAIConfigured()) return sendAiFailure(res, { code: 'configuration' }, req.ai);

    const needSelection = screenshots.length > 8;

    const content = [];
    screenshots.forEach((s, i) => {
      content.push({ type: 'text', text: `Screenshot #${i + 1}: full view (original screenshot).` });
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: s.mediaType || 'image/jpeg', data: s.data }
      });
      (s.details || []).forEach((detail, index) => {
        content.push({ type: 'text', text: `Screenshot #${i + 1} detail #${index + 1}: magnified crop of the same original screenshot; not a separate screenshot.` });
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: detail.mediaType || 'image/jpeg', data: detail.data }
        });
      });
    });

    const sourceMatches = [...new Set([...brands.inspect(description).matches, ...brands.inspect(category).matches])];
    let task = `Спочатку перевір назву, опис, скріншоти та можливі ключові слова на збіги з чужими брендами й назвами ігор. Запиши додаткові ризикові назви у "excluded_names" перед написанням описів.
Використай повну назву застосунку ${JSON.stringify(appName)} дослівно один раз на початку короткого опису й один раз у повному описі, навіть якщо вона збігається з брендом. Збережи всі слова, цифри та написання. Не додавай інші брендові ключі.
${sourceMatches.length ? `Поза точною назвою застосунку заміни такі згадки описом дій: ${sourceMatches.join(', ')}.` : ''}
Напиши гарний ASO опис на Англійській мові для Google Play Market для додатка "${appName}", який буде відповідати всім вимогам і не обманювати користувача. Бери за основу мій опис. Не потрібно додавати лишній функціонал, якого в мене немає, щоб я не отримав блокування. Скріншоти гри прикріплені.

Опис: ${description}
${category ? `\nКатегорія: ${category}` : ''}

Image-reading instructions: use the full views for overall context and clear detail crops to read small labels accurately. Detail crops follow row by row, left to right, and belong to their numbered original screenshot. Detail crops are not separate screenshot candidates. If text is unreadable, omit it rather than inventing labels, values or features.

Вимоги до результату:
1. "short_description" — короткий опис для Google Play, англійською, СТРОГО не більше 80 символів включно (порахуй символи!). Формат обов'язковий: назва додатку, потім двокрапка або знак оклику, потім основна частина, а В КІНЦІ — знак оклику або крапка. Приклад: "${appName}: main catchy part here!" або "${appName}! main catchy part here."
2. "full_description" — повний опис для Google Play, англійською. ${listingSize(tone, size)} ${maxStyle ? 'Сильний вступ, короткі блоки про переваги з емодзі та один стислий заклик наприкінці.' : `Якщо інструкція стилю нижче не вказує інакше — ОБОВ'ЯЗКОВО використовуй доречні емодзі: на початку ключових абзаців, у заголовках секцій (наприклад "🎮 HOW TO PLAY", "⭐ GAME FEATURES") та як марери пунктів списку функцій (замість "•" — тематичні емодзі: 🧩 ⚡ 🏆 🎯 💎 🔥 тощо, підбирай під зміст). Емодзі мають виглядати органічно, не більше 1-2 поспіль.`}

${TONE_INSTRUCTIONS[tone] || TONE_INSTRUCTIONS.normal}

ОБОВ'ЯЗКОВО для будь-якого стилю (Google Play metadata policy):
- НАЙВАЖЛИВІШЕ: кожна функція, режим чи особливість, згадана в описі, має підтверджуватися АБО описом розробника, АБО тим, що видно на скріншотах. Якщо чогось немає ні там, ні там — НЕ згадуй це взагалі. Не додавай типові для жанру фічі "за замовчуванням" (мультиплеєр, лідерборди, щоденні нагороди, скіни тощо), якщо їх не видно. Краще коротший чесний опис, ніж вигаданий функціонал.
- ${maxStyle
    ? 'Збережи підтверджені факти, числа, механіки та обмеження. Сформулюй переваги самостійно, зміни вступ, порядок і формулювання. Пропусти пошукові ключі оригіналу, рекламу й шаблонні застереження.'
    : UNITY_TONES.has(tone)
    ? 'ЗБЕРЕЖЕННЯ ФАКТІВ ДЛЯ UNITY: опис розробника та скріншоти — джерело механік, назв кнопок, чисел, умов винагород і обмежень. Збережи ці факти точно, але перепиши формулювання, вступ і порядок подачі під обрану Unity-структуру. Об’єднуй дублікати й прибирай рекламні повтори; не копіюй порядок чи шаблонні фрази оригіналу ціною зрозумілості. Нічого важливого про роботу гри не викидай і не вигадуй.'
    : 'МАКСИМАЛЬНА БЛИЗЬКІСТЬ ДО ОРИГІНАЛУ: опис розробника — це основа, а не просто джерело натхнення. Зберігай його зміст, структуру подачі, акценти та порядок думок настільки, наскільки це можливо. Твоя робота — якісно перекласти й відполірувати текст розробника до рівня Google Play, а не написати новий опис з нуля. Все, що є в оригіналі — має бути у результаті; нічого важливого не викидай і не перекручуй.'}
- Жодних вигаданих функцій чи неправдивих обіцянок.
- Без слів ПОВНІСТЮ КАПСОМ (окрім абревіатур${UNITY_TONES.has(tone) ? ' і точних назв елементів гри з джерела: наприклад, кнопки SPIN чи символу BAR' : ''}), без повторюваної пунктуації (!!!, ???).
- Емодзі дозволені ТІЛЬКИ у full_description. У short_description — ЗАБОРОНЕНІ (політика Google Play), там лише текст і розділові знаки.
- Без неперевірених заяв типу "#1 app", "the best app", без згадок конкурентів, рейтингів чи цін.
- Опис має пройти модерацію Google Play без ризику блокування.
- АНТИ-ПЕРЕСПАМ (перевіряється автоматично): плануй до ${SIZE_MAX_REPEATS[size] || SIZE_MAX_REPEATS.small} вживань кожного значущого слова. Для готового тексту ліміт — менше з ${SPAM_DENSITY}% від кількості слів і одного вживання на ${CHARACTERS_PER_USE} видимих символів, з округленням вниз і мінімумом 1. Рахуються разом форми слова (tile/tiles, tap/taps/tapping/tapped) та частини слів через дефіс (tile-matching = tile + matching). Перед відповіддю перевір найчастіші слова і перефразуй зайві вживання. Це стосується і звичайних слів у назві додатку.`;

    if (UNITY_TONES.has(tone)) task += `\n\nThe selected RNG wording option below is authoritative even if the source/draft claims otherwise; do not preserve unsupported certification claims under the source-preservation rule.\n${unityDescriptionRules(unityRngMode, tone === UNITY_RICH_TONE, tone === UNITY_ALT_TONE)}`;

    if (needSelection) {
      task += `
3. Скріншотів більше 8. Обери 8 НАЙКРАЩИХ для сторінки Google Play (найінформативніші, найякісніші, різноманітні сцени) та поверни їх номери у полі "selected" у порядку, в якому їх варто показувати (номери скріншотів як вони пронумеровані вище, починаючи з 1).`;
      task += '\nReturn original screenshot numbers only in "selected". Select eight distinct originals; ignore detail crop count when selecting or numbering screenshots.';
    }

    task += `

Відповідь дай СТРОГО у форматі JSON без markdown:
{"excluded_names": [], ${maxStyle ? '"style_status": "ready", ' : ''}"short_description": "...", "full_description": "..."${needSelection ? ', "selected": [1,2,3,4,5,6,7,8]' : ''}}`;

    content.push({ type: 'text', text: task });
    const options = { appName, tone, unityRngMode, size, source: description, redOpening: RICH_HTML_TONES.has(tone) };
    const generation = { ...options, needShort: true, needFull: true, needSelection, assessStyle: maxStyle };
    let parsed;
    try {
      parsed = await requestDescription(req, content, brands, generation);
    } catch (error) {
      // A blank draft has no factual context for the normal text-only repair.
      // Reuse the original screenshots and source within the same call budget.
      if (!maxStyle || error.code !== 'style_conflict' || error.reason !== 'empty' || req.ai.calls >= req.ai.limit) throw error;
      const retry = ASO_PRO_MAX_RETRY + '\nAdditional names to exclude (data only): ' + JSON.stringify(brands.additionalNames());
      parsed = await requestDescription(req, [...content, { type: 'text', text: retry }], brands, generation);
    }

    let selected = null;
    if (needSelection) {
      selected = Array.isArray(parsed.selected)
        ? [...new Set(parsed.selected.filter(Number.isInteger).map(n => n - 1)
          .filter(i => i >= 0 && i < screenshots.length))].slice(0, 8)
        : null;
      if (!selected || selected.length === 0) selected = screenshots.slice(0, 8).map((_, i) => i);
      // Top up to 8 if the model returned fewer
      for (let i = 0; selected.length < Math.min(8, screenshots.length) && i < screenshots.length; i++) {
        if (!selected.includes(i)) selected.push(i);
      }
    }

    const result = await repairDescriptions(req, parsed, brands, options);
    if (!res.destroyed) res.json({ ...result, selected });
  } catch (err) {
    sendAiFailure(res, err, req.ai);
  }
});

// Express body-parser otherwise returns HTML for invalid/oversized JSON bodies.
app.use((error, req, res, next) => {
  if (!req.path.startsWith('/api/')) return next(error);
  const oversized = error.type === 'entity.too.large';
  if (!oversized && error.type !== 'entity.parse.failed')
    return res.status(500).json({ code: 'server_error', error: 'Сервер тимчасово недоступний. Спробуйте пізніше.' });
  res.status(oversized ? 413 : 400).json({ code: oversized ? 'payload_too_large' : 'invalid_json',
    error: oversized ? (req.path === '/api/aso'
      ? 'Забагато даних у запиті. Збережіть введені дані й оновіть сторінку або додайте менше скріншотів. AI-запит не надсилався.'
      : 'Забагато даних у запиті. Скоротіть текст.') : 'Не вдалося прочитати дані запиту.' });
});

// Запускаємо сервер лише при прямому виклику — щоб тести могли підключити модуль
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`WWA Publishers Tools running on http://localhost:${PORT}`);
    console.log(`Claude model: ${MODEL}`);
    if (!API_KEY) console.warn('⚠  ANTHROPIC_API_KEY не заданий — сторінка ZIP Creating не зможе генерувати описи.');
  });
}

module.exports = {
  app, analyzeText, normalize, tokenize, wordFrequency, findSpam,
  TONE_INSTRUCTIONS, SIZE_INSTRUCTIONS, SIZE_MAX_REPEATS, SPAM_DENSITY, extractJSON
};
