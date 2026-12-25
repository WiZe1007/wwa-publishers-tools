const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { app } = require('../server');
const { createAiRequest } = require('../lib/ai-request');
const { LIMITS } = require('../public/js/ai-screenshots');
const cleanText = Array.from({ length: 80 }, (_, i) => i === 0 ? 'Demo' : `detail${i}`).join(' ');
const spamText = 'orchard '.repeat(8) + cleanText;
const draft = { excluded_names: [], short_description: 'Demo: Explore.', full_description: cleanText };
const body = { appName: 'Demo', description: 'An offline garden guide.', tone: 'aso_pro', size: 'small', screenshots: [] };

async function fixture(t, callClaude) {
  const original = { callClaude: app.locals.callClaude, isAIConfigured: app.locals.isAIConfigured };
  app.locals.callClaude = callClaude; app.locals.isAIConfigured = () => true;
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(() => { server.closeAllConnections(); server.close(); Object.assign(app.locals, original); });
  return async (path = '/api/aso', payload = body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof payload === 'string' ? payload : JSON.stringify(payload)
    });
    assert.match(response.headers.get('content-type'), /json/);
    return { status: response.status, data: await response.json() };
  };
}
test('ASO successful generation returns both fields and makes one provider call', async t => {
  let calls = 0;
  const post = await fixture(t, async (content, options) => { calls++; assert.ok(options.signal); return JSON.stringify(draft); });
  const { status, data } = await post();
  assert.equal(status, 200); assert.equal(calls, 1); assert.equal(data.usage.limit, 2);
  assert.equal(data.fullDescription, cleanText); assert.equal(data.shortDescription, draft.short_description);
});

test('ASO repairs leaking AI color scopes without another provider call', async t => {
  let calls = 0;
  const broken = '<b><font color="red">Explore gardens.\n\n' + cleanText + '</font></b>';
  const post = await fixture(t, async () => { calls++; return JSON.stringify({ ...draft, full_description: broken }); });
  const { data, status } = await post('/api/aso', { ...body, tone: 'aso_rich_html' });
  const { checkDescriptionFormat, formatDescription } = require('../public/js/description-format');
  assert.equal(status, 200); assert.equal(calls, 1);
  assert.equal(checkDescriptionFormat(data.fullDescription).valid, true);
  assert.equal(formatDescription(data.fullDescription).text, formatDescription(broken).text);
});

test('manual formatting defects are repaired for free when there is no repetition to rewrite', async t => {
  const post = await fixture(t, () => assert.fail('A formatting repair must not call Claude'));
  const { data, status } = await post('/api/fix-spam', { text: '<b><font color="red">Explore gardens.\n\n' + cleanText + '</font></b>' });
  assert.equal(status, 200); assert.equal(data.fixAttempts, 0);
  assert.equal(require('../public/js/description-format').checkDescriptionFormat(data.fullDescription).valid, true);
});

test('a 1637-character description flags seven spins at 2.29% and accepts six after repair', async t => {
  const words = ['spin', 'spin', 'spin', 'spin', 'spins', 'spins', 'spinning',
    ...Array(6).fill('reels'), 'Demo', ...Array(11).fill('and')];
  const filler = Array.from({ length: 306 - words.length }, (_, index) => `w${index.toString(36).padStart(3, '0')}`);
  const extraChars = 1637 - [...words, ...filler].join(' ').length;
  const visible = [...words, ...filler.map((word, index) => index < extraChars ? `${word}x` : word)].join(' ');
  assert.equal(visible.length, 1637);
  const text = visible.replace('spin', '<b>spin</b>');
  const repaired = text.replace('<b>spin</b>', '<b>turn</b>');
  let calls = 0;
  const post = await fixture(t, async content => {
    if (++calls === 1) return JSON.stringify({ ...draft, full_description: text });
    assert.match(content[0].text, /"spin".*must appear at most 6 times/);
    return JSON.stringify({ excluded_names: [], full_description: repaired });
  });

  const checked = await post('/api/spam-check', { text });
  assert.equal(checked.data.totalWords, 306);
  assert.equal(checked.data.maxAllowed, 6);
  assert.deepEqual(checked.data.spam, [{ word: 'spin', count: 7, density: 2.29 }]);
  assert.equal(calls, 0);

  const generated = await post();
  assert.equal(generated.status, 200);
  assert.equal(generated.data.fullDescription, repaired);
  assert.equal(generated.data.spamCheck.clean, true);
  assert.equal(calls, 2);
});

for (const tone of ['aso_rich_html', 'tiktok_aso_max_rich_html']) test(`${tone} reaches generation and repair while markup never dilutes repetition counts`, async t => {
  let calls = 0;
  const richDraft = '<b><font color="#D32F2F">Explore gardens.</font></b>\n\n' + cleanText;
  const post = await fixture(t, async content => {
    const prompt = content.find(block => block.type === 'text').text;
    assert.match(prompt, /ASO RICH HTML/);
    assert.match(prompt, /<b>/);
    assert.match(prompt, /#D32F2F/);
    if (calls === 0) assert.match(prompt, tone === 'aso_rich_html' ? /КРОК 1 — КЛЮЧОВІ СЛОВА/ : /КРОК 1\. СЕМАНТИЧНЕ ЯДРО/);
    if (tone === 'tiktok_aso_max_rich_html') {
      assert.match(prompt, /Real-money cash-outs are strictly blocked/);
      assert.match(prompt, /Players interact with virtual elements/);
      assert.match(prompt, /do not represent real-money gambling/);
    }
    if (++calls === 1) return JSON.stringify({ excluded_names: [], short_description: '<b>Demo</b>: Explore.', full_description: '<b>orchard</b> '.repeat(8) + cleanText });
    return JSON.stringify({ excluded_names: [], full_description: '<i>Explore gardens.</i>\n\n' + cleanText });
  });
  const { status, data } = await post('/api/aso', { ...body, tone });
  assert.equal(status, 200);
  assert.equal(calls, 2);
  assert.equal(data.fullDescription, richDraft);
  assert.equal(data.shortDescription, 'Demo: Explore.');
  assert.equal(data.spamCheck.totalWords, 82);
  assert.equal(data.spamCheck.clean, true);
});
for (const markedUp of [true, false]) test(`manual repair of TikTok rich HTML carries formatting and compliance for ${markedUp ? 'HTML' : 'plain text'}`, async t => {
  const post = await fixture(t, async content => {
    assert.match(content[0].text, /ASO RICH HTML/);
    assert.match(content[0].text, /Real-money cash-outs are strictly blocked/);
    assert.match(content[0].text, /In-App Purchases/);
    return JSON.stringify({ excluded_names: [], full_description: '<i>Explore gardens.</i>\n\n' + cleanText });
  });
  const { status, data } = await post('/api/fix-spam', {
    tone: 'tiktok_aso_max_rich_html',
    text: markedUp ? '<b><font color="#D32F2F">' + 'orchard '.repeat(8) + '</font></b>\n\n' + cleanText
      : 'orchard '.repeat(8) + cleanText
  });
  assert.equal(status, 200);
  assert.equal(data.fullDescription, '<b><font color="#D32F2F">Explore gardens.</font></b>\n\n' + cleanText);
  assert.equal(data.usage.calls, 1);
});
for (const output of ['', '{"short_description":', '{}', 'null', '{"short_description":"Demo.","full_description":7}']) {
  test(`ASO rejects incomplete model data without an automatic paid retry: ${output || 'empty'}`, async t => {
    let calls = 0;
    const post = await fixture(t, async () => { calls++; return output; });
    const { status, data } = await post();
    assert.equal(status, 502); assert.equal(data.code, 'invalid_response'); assert.equal(calls, 1);
    assert.ok(data.error); assert.equal(data.fullDescription, undefined);
  });
}
for (const [error, status, code] of [
  [{ code: 'timeout' }, 504, 'timeout'], [{ status: 401 }, 503, 'configuration'],
  [{ code: 'output_limit' }, 502, 'output_limit'],
  [{ status: 429 }, 429, 'rate_limit'], [{}, 502, 'provider_error']
]) test(`ASO failure ${code} returns safe structured JSON and stops`, async t => {
  let calls = 0;
  const post = await fixture(t, async () => { calls++; throw Object.assign(new Error('secret-provider-message'), error); });
  const response = await post();
  assert.equal(response.status, status); assert.equal(response.data.code, code); assert.equal(calls, 1);
  assert.doesNotMatch(response.data.error, /secret-provider-message/);
});
test('ASO repair timeout preserves the generated draft instead of losing the entire result', async t => {
  let calls = 0;
  const post = await fixture(t, async () => {
    if (++calls === 1) return JSON.stringify({ ...draft, full_description: spamText });
    throw Object.assign(new Error('deadline'), { code: 'timeout' });
  });
  const { status, data } = await post();
  assert.equal(status, 200); assert.equal(data.fullDescription, spamText);
  assert.equal(calls, 2); assert.equal(data.usage.calls, 2); assert.equal(data.spamCheck.clean, false);
  assert.match(data.warning, /Отриманий опис збережено/);
});
test('ASO auto repair stops at two total provider calls even when spam remains', async t => {
  let calls = 0;
  const post = await fixture(t, async () => { calls++; return JSON.stringify({ ...draft, full_description: spamText }); });
  const { status, data } = await post();
  assert.equal(status, 200); assert.equal(calls, 2); assert.equal(data.spamCheck.fixAttempts, 1);
  assert.equal(data.spamCheck.clean, false);
});
test('manual spam repair also stops at two calls and preserves its best text', async t => {
  let calls = 0;
  const post = await fixture(t, async () => { calls++; return JSON.stringify({ excluded_names: [], full_description: spamText }); });
  const { status, data } = await post('/api/fix-spam', { appName: 'Demo', text: spamText });
  assert.equal(status, 200); assert.equal(calls, 2); assert.equal(data.fullDescription, spamText);
  assert.equal(data.spamCheck.clean, false);
});
test('manual repair restores the red bold opening when AI drops its formatting', async t => {
  const post = await fixture(t, async () => JSON.stringify({ excluded_names: [], full_description: '<i>Explore gardens.</i>\n\n' + cleanText }));
  const { status, data } = await post('/api/fix-spam', {
    text: '<b><font color="#D32F2F">' + 'orchard '.repeat(8) + '</font></b>\n\n' + cleanText
  });
  assert.equal(status, 200);
  assert.equal(data.fullDescription, '<b><font color="#D32F2F">Explore gardens.</font></b>\n\n' + cleanText);
  assert.equal(data.fixAttempts, 1);
});
test('manual repair provider failure keeps the input and shows a warning', async t => {
  const post = await fixture(t, async () => { throw new TypeError('private network detail'); });
  const { status, data } = await post('/api/fix-spam', { text: spamText });
  assert.equal(status, 200); assert.equal(data.fullDescription, spamText);
  assert.match(data.warning, /Поточний опис збережено/); assert.doesNotMatch(data.warning, /private network detail/);
});
test('malformed HTTP JSON is rejected as JSON before invoking AI', async t => {
  const post = await fixture(t, () => assert.fail('Must not call AI'));
  const { status, data } = await post('/api/aso', '{"appName":');
  assert.equal(status, 400); assert.equal(data.code, 'invalid_json');
});
test('invalid screenshots are rejected before invoking AI', async t => {
  const post = await fixture(t, () => assert.fail('Must not call AI'));
  const { status } = await post('/api/aso', { ...body, screenshots: ['bad-image'] });
  assert.equal(status, 400);
});

test('ASO forwards full views and their ordered details in one call without selecting crops', async t => {
  const screenshots = Array.from({ length: 8 }, (_, index) => ({
    mediaType: 'image/png', data: `full-${index + 1}`, width: 1080, height: 1920,
    ...(index === 0 ? { details: [
      { mediaType: 'image/png', data: 'top-left', width: 1080, height: 960 },
      { mediaType: 'image/png', data: 'bottom-right', width: 1080, height: 960 }
    ] } : {})
  }));
  let calls = 0, sent;
  const post = await fixture(t, async content => { calls++; sent = content; return JSON.stringify(draft); });
  const { status, data } = await post('/api/aso', { ...body, screenshots });
  assert.equal(status, 200);
  assert.equal(calls, 1);
  assert.equal(data.selected, null);
  assert.deepEqual(sent.filter(block => block.type === 'image').map(block => block.source.data), [
    'full-1', 'top-left', 'bottom-right', 'full-2', 'full-3', 'full-4', 'full-5', 'full-6', 'full-7', 'full-8'
  ]);
  assert.match(sent[0].text, /Screenshot #1.*full view/i);
  assert.match(sent[2].text, /Screenshot #1.*detail #1/i);
  assert.match(sent[4].text, /Screenshot #1.*detail #2/i);
  assert.match(sent[2].text, /same original|same screenshot/i);
  assert.match(sent.at(-1).text, /row.by.row.*left.to.right/i);
  assert.match(sent.at(-1).text, /unreadable/i);
});

test('ASO selection contains eight unique integer original indices despite duplicate crop-like numbers', async t => {
  let sent;
  const screenshots = Array.from({ length: 9 }, (_, index) => ({ data: `full-${index + 1}`,
    details: [{ data: `detail-${index + 1}` }] }));
  const post = await fixture(t, async content => {
    sent = content;
    return JSON.stringify({ ...draft, selected: [9, 9, 1.5, 10, '3', 2, null, 1] });
  });
  const { status, data } = await post('/api/aso', { ...body, screenshots });
  assert.equal(status, 200);
  assert.deepEqual(data.selected, [8, 1, 0, 2, 3, 4, 5, 6]);
  assert.equal(sent.filter(block => block.type === 'image').length, 18);
  assert.match(sent.at(-1).text, /original screenshot numbers only/i);
  assert.match(sent.at(-1).text, /crops.*not.*separate|details.*not.*separate/i);
});

for (const [name, screenshot] of [
  ['non-array details', { data: 'full', details: {} }],
  ['empty detail data', { data: 'full', details: [{ data: '' }] }],
  ['unsupported detail MIME', { data: 'full', details: [{ data: 'detail', mediaType: 'image/svg+xml' }] }],
  ['invalid detail dimensions', { data: 'full', details: [{ data: 'detail', width: 0, height: 100 }] }],
  ['too many details', { data: 'full', details: Array.from({ length: 5 }, () => ({ data: 'detail' })) }]
]) {
  test(`ASO rejects ${name} before invoking AI`, async t => {
    let calls = 0;
    const post = await fixture(t, async () => { calls++; return JSON.stringify(draft); });
    const { status, data } = await post('/api/aso', { ...body, screenshots: [screenshot] });
    assert.equal(status, 400);
    assert.equal(data.code, 'validation');
    assert.equal(calls, 0);
  });
}

test('ASO rejects an oversized detail before invoking AI', async t => {
  let calls = 0;
  const post = await fixture(t, async () => { calls++; return JSON.stringify(draft); });
  const { status, data } = await post('/api/aso', { ...body,
    screenshots: [{ data: 'full', details: [{ data: 'a'.repeat(8 * 1024 * 1024 + 1) }] }] });
  assert.equal(status, 400);
  assert.equal(data.code, 'validation');
  assert.equal(calls, 0);
});

test('ASO rejects too many original and detail images together before invoking AI', async t => {
  let calls = 0;
  const post = await fixture(t, async () => { calls++; return JSON.stringify(draft); });
  const screenshots = Array.from({ length: 21 }, () => ({ data: 'full',
    details: Array.from({ length: 4 }, () => ({ data: 'detail' })) }));
  const { status, data } = await post('/api/aso', { ...body, screenshots });
  assert.equal(status, 400);
  assert.equal(data.code, 'validation');
  assert.equal(calls, 0);
});

test('ASO bounds text fields before reviewing names or invoking AI', async t => {
  let calls = 0;
  const post = await fixture(t, async () => { calls++; return JSON.stringify(draft); });
  for (const fields of [{ appName: 'a'.repeat(81) }, { category: 'b'.repeat(1025) },
    { description: 'c'.repeat(128 * 1024 + 1) }, { description: ['invalid'] }]) {
    assert.equal((await post('/api/aso', { ...body, ...fields })).status, 400);
  }
  assert.equal(calls, 0);
});

test('ASO rejects a JSON request over its byte budget before invoking AI', async t => {
  let calls = 0;
  const post = await fixture(t, async () => { calls++; return JSON.stringify(draft); });
  // UTF-8 byte size exceeds the limit while the character count stays below it.
  const { status, data } = await post('/api/aso', { ...body, padding: 'é'.repeat(LIMITS.requestBytes / 2) });
  assert.equal(status, 413);
  assert.equal(data.code, 'payload_too_large');
  assert.match(data.error, /AI-запит не надсилався/);
  assert.equal(calls, 0);
  assert.equal((await post('/api/aso', {})).status, 400);
});

for (const length of [LIMITS.requestBytes - 1, undefined]) {
  test(`ASO reserves space before parsing a ${length ? 'large' : 'chunked'} upload and releases it on disconnect`, async t => {
    const server = await new Promise(resolve => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const url = base + '/api/aso';
    const headers = { 'Content-Type': 'application/json' };
    const started = new Promise(resolve => server.once('request', (req, res) => resolve(res)));
    const upload = http.request(url, { method: 'POST',
      headers: length ? { ...headers, 'Content-Length': length } : headers });
    upload.on('error', () => {}); // Expected socket reset when aborting the partial upload.
    upload.write('{');
    const first = await started;
    const closed = new Promise(resolve => first.once('close', resolve));
    const send = () => fetch(url, { method: 'POST', headers, body: '{}' });
    const busy = await send();
    assert.equal(busy.status, 429);
    assert.equal((await busy.json()).code, 'busy');
    assert.equal((await fetch(base + '/api/health')).status, 200);
    upload.destroy();
    await closed;
    assert.equal((await send()).status, 400);
  });
}

test('real deadline returns JSON even when a provider ignores cancellation', async t => {
  const demo = express(); demo.use(express.json());
  let calls = 0, observedSignal;
  demo.post('/generate', createAiRequest({ timeoutMs: 10, callClaude: () => (content, { signal }) => {
    calls++; observedSignal = signal; return new Promise(() => {});
  } }), async (req, res) => {
    try { await req.ai.run('data'); } catch (error) { res.status(504).json({ code: error.code }); }
  });
  const server = await new Promise(resolve => { const instance = demo.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/generate`, { method: 'POST' });
  assert.equal(response.status, 504); assert.equal((await response.json()).code, 'timeout');
  assert.equal(observedSignal.aborted, true); assert.equal(calls, 1);
});

test('disconnect cancels provider work and releases the concurrency slot', async t => {
  const demo = express();
  let calls = 0, firstSignal, releaseStart, releaseClose;
  const started = new Promise(resolve => { releaseStart = resolve; });
  const closed = new Promise(resolve => { releaseClose = resolve; });
  demo.post('/generate', createAiRequest({ timeoutMs: 1000, maxActive: 1, callClaude: () => (content, { signal }) => {
    calls++;
    if (calls === 1) { firstSignal = signal; releaseStart(); return new Promise(() => {}); }
    return 'done';
  } }), async (req, res) => {
    res.once('close', releaseClose);
    try { const value = await req.ai.run('data'); res.json({ value }); }
    catch { if (!res.destroyed) res.status(504).json({ error: 'cancelled' }); }
  });
  const server = await new Promise(resolve => { const instance = demo.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/generate`, controller = new AbortController();
  const pending = fetch(url, { method: 'POST', signal: controller.signal }).catch(error => error);
  await started;
  const busy = await fetch(url, { method: 'POST' });
  assert.equal(busy.status, 429); assert.equal(calls, 1);
  controller.abort(); await pending; await closed;
  assert.equal(firstSignal.aborted, true);
  const next = await fetch(url, { method: 'POST' });
  assert.equal(next.status, 200); assert.equal((await next.json()).value, 'done'); assert.equal(calls, 2);
});

test('brand review precedes writing and checks source matches without an extra AI call', async t => {
  let request;
  const post = await fixture(t, async (content, options) => {
    request = { content, options };
    return JSON.stringify(draft);
  });
  const { status, data } = await post('/api/aso', {
    ...body, description: 'Ready to try ice fishing against the clock?', screenshots: [{ data: 'screen' }]
  });
  assert.equal(status, 200);
  assert.equal(data.usage.calls, 1);
  assert.equal(request.options.schema.required[0], 'excluded_names');
  assert.match(request.options.system, /Before choosing keywords.*screenshots.*third-party trademarks/);
  assert.match(request.options.system, /Ice Fishing, Tower Rush, Chicken Road/);
  assert.match(request.options.system, /exact complete app name/);
  assert.match(request.content.at(-1).text, /заміни такі згадки описом дій: Ice Fishing/);
  assert.doesNotMatch(JSON.stringify(data), /excluded_names|ice fishing/i);
});

for (const appName of ['Tower Rush', 'Tower Rush 2', 'Towery Rushy', 'River & Lake (2+)', 'Sunrise Dash']) {
  test(`the supplied name "${appName}" is allowed intact in both descriptions, even if flagged`, async t => {
    const short = `${appName}: Line up each floor!`;
    const full = `Time your drop in ${appName}. Stack blocks as high as possible.`;
    const post = await fixture(t, async () => JSON.stringify({
      excluded_names: [appName], short_description: short, full_description: full
    }));
    const { status, data } = await post('/api/aso', { ...body, appName, tone: 'aso_rich_html' });
    assert.equal(status, 200);
    assert.equal(data.usage.calls, 1);
    assert.equal(data.shortDescription, short);
    assert.equal(require('../public/js/description-format').formatDescription(data.fullDescription).text, full);
  });
}

test('repair replaces both misleading keywords and a shortened title, preserving screenshot selection', async t => {
  const calls = [];
  const post = await fixture(t, async (content, options) => {
    calls.push({ content, options });
    return JSON.stringify(calls.length === 1
      ? { excluded_names: [], short_description: 'Tower Rush: Drop a block!',
          full_description: 'Try Tower Rush 2. Play <b>Tower</b>&nbsp;Rush!', selected: [9,8,7,6,5,4,3,2] }
      : { excluded_names: [], short_description: 'Tower Rush 2: Stack blocks!',
          full_description: 'Time your next drop in Tower Rush 2.' });
  });
  const { status, data } = await post('/api/aso', {
    ...body, appName: 'Tower Rush 2', screenshots: Array.from({ length: 9 }, () => ({ data: 'image' }))
  });
  assert.equal(status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].content.length, 1);
  assert.deepEqual(calls[1].options.schema.required, ['excluded_names', 'short_description', 'full_description']);
  assert.match(calls[1].content[0].text, /exact complete app name "Tower Rush 2"/);
  assert.equal(data.shortDescription, 'Tower Rush 2: Stack blocks!');
  assert.equal(data.fullDescription, 'Time your next drop in Tower Rush 2.');
  assert.deepEqual(data.selected, [8,7,6,5,4,3,2,1]);
});

test('reported names remain excluded during automatic and subsequent manual repairs', async t => {
  const calls = [];
  const post = await fixture(t, async (content, options) => {
    calls.push({ content, options });
    return JSON.stringify(calls.length === 1
      ? { ...draft, excluded_names: ['Sunrise Dash'], full_description: 'Demo: Try sunrise-dash.' }
      : { excluded_names: [], full_description: 'Guide the runner in Demo.' });
  });
  const { status, data } = await post();
  assert.equal(status, 200);
  assert.equal(data.fullDescription, 'Guide the runner in Demo.');
  assert.deepEqual(data.excludedNames, ['Sunrise Dash']);
  const manual = await post('/api/fix-spam', { appName: 'Demo', text: 'Demo: SunriseDash!', excludedNames: data.excludedNames });
  assert.equal(manual.status, 200);
  assert.equal(manual.data.fullDescription, data.fullDescription);
  assert.equal(calls.length, 3);
  for (const call of calls.slice(1)) {
    assert.match(call.content[0].text, /Sunrise Dash/);
    assert.match(call.options.system, /third-party trademarks/);
    assert.deepEqual(call.options.schema.required, ['excluded_names', 'full_description']);
  }
});

for (const [reason, appName, short, full] of [
  ['lowercase rich opening from the report', 'Winter Fishing', 'Winter Fishing: Catch fish!',
    '<b><font color="#D32F2F">Ready to try ice fishing against the clock?</font></b> Get Winter Fishing.'],
  ['second title as a keyword', 'Tower Rush', 'Tower Rush: Stack blocks!', 'Tower Rush offers more Tower Rush.'],
  ['extra keyword in short only', 'Towery Rushy', 'Towery Rushy: Play TowerRush!', 'Stack in Towery Rushy.'],
  ['missing original name', 'Towery Rushy', 'Towery Rushy: Stack blocks!', 'Stack colorful floors.'],
  ['rewritten name', 'Towery Rushy', 'Tower Rush: Stack blocks!', 'Welcome to Tower Rush.'],
  ['other brand after the title', 'Chicken Road', 'Chicken Road: Jump!', 'Chicken Road with ice-fishing.'],
  ['brand spanning a title boundary', 'Tower', 'Tower: Build up!', 'Tower Rush is here.']
]) {
  test(`no unsafe draft is returned after two attempts: ${reason}`, async t => {
    let calls = 0;
    const post = await fixture(t, async () => {
      calls++;
      return JSON.stringify({ excluded_names: [], short_description: short, full_description: full });
    });
    const { status, data } = await post('/api/aso', { ...body, appName, tone: 'aso_rich_html' });
    assert.equal(calls, 2);
    assert.equal(status, 422);
    assert.equal(data.code, 'brand_conflict');
    assert.equal(data.shortDescription, undefined);
    assert.equal(data.fullDescription, undefined);
  });
}

test('failed brand repair never exposes the unsafe draft, even on timeout', async t => {
  let calls = 0;
  const post = await fixture(t, async () => {
    if (++calls === 1) return JSON.stringify({ ...draft, full_description: 'Demo: Try Chicken Road.' });
    throw Object.assign(new Error('timeout'), { code: 'timeout' });
  });
  const { status, data } = await post();
  assert.equal(status, 422);
  assert.equal(calls, 2);
  assert.doesNotMatch(JSON.stringify(data), /chicken road|fullDescription|shortDescription/i);
});

test('a better repetition score cannot win if the rewrite introduced an excluded name', async t => {
  let calls = 0;
  const post = await fixture(t, async () => JSON.stringify(++calls === 1
    ? { ...draft, full_description: spamText }
    : { excluded_names: [], full_description: 'Demo: Explore Chicken Road.' }));
  const { status, data } = await post();
  assert.equal(status, 200);
  assert.equal(data.fullDescription, spamText);
  assert.equal(data.spamCheck.clean, false);
  assert.match(data.warning, /перевірку назв/);
});

test('manual AI repair keeps the exact title and removes extra brand mentions without keyword spam', async t => {
  const post = await fixture(t, async () => JSON.stringify({
    excluded_names: [], full_description: 'Cast your line in Ice Fishing.'
  }));
  const { status, data } = await post('/api/fix-spam', {
    appName: 'Ice Fishing', text: 'Ice Fishing invites you to try Chicken Road.'
  });
  assert.equal(status, 200);
  assert.equal(data.fixAttempts, 1);
  assert.equal(data.fullDescription, 'Cast your line in Ice Fishing.');
});

test('missing or malformed AI brand reviews are rejected before using the descriptions', async t => {
  const values = [undefined, 'ok', [null], [42], [' ']];
  let calls = 0;
  const post = await fixture(t, async () => JSON.stringify({ ...draft, excluded_names: values[calls++] }));
  for (const _ of values) {
    const { status, data } = await post();
    assert.equal(status, 502);
    assert.equal(data.code, 'invalid_response');
    assert.equal(data.fullDescription, undefined);
  }
  assert.equal(calls, values.length);
});

test('repair of just the short description leaves a valid full description untouched', async t => {
  const schemas = [];
  const full = '<b>Jump</b> over the stream in Brook Trail.';
  const post = await fixture(t, async (content, options) => {
    schemas.push(options.schema.required);
    return JSON.stringify(schemas.length === 1
      ? { excluded_names: [], short_description: 'Brook Trail: Try Chicken Road!', full_description: full }
      : { excluded_names: [], short_description: 'Brook Trail: Jump across streams!' });
  });
  const { status, data } = await post('/api/aso', { ...body, appName: 'Brook Trail' });
  assert.equal(status, 200);
  assert.deepEqual(schemas[1], ['excluded_names', 'short_description']);
  assert.equal(data.shortDescription, 'Brook Trail: Jump across streams!');
  assert.equal(data.fullDescription, full);
  assert.equal(data.usage.calls, 2);
});

test('new exclusions from a rewrite are applied to unchanged fields and fallback drafts', async t => {
  let calls = 0;
  const post = await fixture(t, async () => JSON.stringify(++calls === 1
    ? { ...draft, short_description: 'Demo: Try Skyline Runner!', full_description: spamText }
    : { excluded_names: ['Skyline Runner'], full_description: cleanText }));
  const { status, data } = await post();
  assert.equal(status, 422);
  assert.equal(calls, 2);
  assert.equal(data.code, 'brand_conflict');
  assert.equal(data.shortDescription, undefined);
});

const maxBody = { ...body, tone: 'aso_pro_max' };
const maxFull = 'A steady breeze carries you in Demo.\n\n🪁 Follow the wind\nWatch the ribbon change direction.\n\nTake your first flight.';

test('ASO Pro Max uses its own benefit-led prompt and exempts only the supplied title', async t => {
  const post = await fixture(t, async (content, options) => {
    assert.match(options.system, /third-party trademarks/);
    assert.match(options.system, /No social casino/);
    assert.match(options.system, /Never disguise/);
    const prompt = content.at(-1).text;
    assert.match(prompt, /ASO Pro Max/);
    assert.match(prompt, /one relevant emoji/);
    assert.match(prompt, /benefit-led/);
    assert.match(prompt, /under 12 words/);
    assert.doesNotMatch(prompt, /МАКСИМАЛЬНА БЛИЗЬКІСТЬ|ОБОВ'ЯЗКОВЕ УТОЧНЕННЯ|GAME FEATURES|GOOD TO KNOW/);
    return JSON.stringify({
      excluded_names: ['Sky Run'],
      short_description: 'Tower Rush 2: Time the drop.',
      full_description: '<b>The platform slides left.</b>\n\n🎯 Time the drop\nA tap sets your next block in Tower Rush 2.'
    });
  });
  const { status, data } = await post('/api/aso', { ...maxBody, appName: 'Tower Rush 2' });
  assert.equal(status, 200);
  assert.equal(data.usage.calls, 1);
  assert.equal(data.fullDescription, 'The platform slides left.\n\n🎯 Time the drop\nA tap sets your next block in Tower Rush 2.');
  assert.deepEqual(data.excludedNames, ['Sky Run']);
});

test('ASO Pro Max repairs only the short line if the restricted term is there', async t => {
  let calls = 0;
  const post = await fixture(t, async (content, options) => {
    if (++calls === 1) return JSON.stringify({ ...draft, short_description: 'Demo: Get free SPINS!', full_description: maxFull });
    assert.match(options.system, /ASO Pro Max/);
    assert.match(content[0].text, /benefit-led/);
    assert.deepEqual(options.schema.required, ['excluded_names', 'short_description']);
    return JSON.stringify({ excluded_names: [], short_description: 'Demo: Trace a trail.' });
  });
  const { status, data } = await post('/api/aso', maxBody);
  assert.equal(status, 200);
  assert.equal(data.usage.calls, 2);
  assert.equal(data.shortDescription, 'Demo: Trace a trail.');
  assert.equal(data.fullDescription, maxFull);
});

for (const phrase of [
  'The social-casino experience.', 'No real money.', 'No real-world value.', 'Virtual rewards only.',
  'Every reward is a jack<b>pot</b>.', 'No GAMBLING or cash-outs.', 'Rоulette and poker.',
  'Hit the s.l.o.t.s.', 'The next b&#101;t.', 'SweetBonanza.', 'Ice Fishing.', 'Visit Demo.',
  'Game features\nCollect stars.', 'A virtual stake starts each round.', 'For ages 18+.', 'No real currency.',
  'All coins are virtual and have no value outside the app.', 'Each prize is virtual.', 'For entertainment purposes only.'
]) {
  test('ASO Pro Max rejects both drafts without leaking the listing: ' + phrase, async t => {
    let calls = 0;
    const post = await fixture(t, async () => {
      calls++;
      return JSON.stringify({ ...draft, full_description: 'Demo.\n\n🎯 Set a goal\n' + phrase });
    });
    const { status, data } = await post('/api/aso', maxBody);
    assert.equal(status, 422);
    assert.equal(calls, 2);
    assert.equal(data.code, 'style_conflict');
    assert.equal(data.shortDescription, undefined);
    assert.equal(data.fullDescription, undefined);
  });
}

test('ASO Pro Max rewrites sentences copied verbatim from the developer and keeps legitimate words', async t => {
  const description = 'A blue kite in Demo crosses the sky above the window.';
  const rewritten = 'A better view opens in Demo.\n\n🪁 Look through the window\nTrack your kite.';
  let calls = 0;
  const post = await fixture(t, async content => {
    if (++calls === 1) return JSON.stringify({ ...draft, full_description: '🪁 Lift off\n' + description });
    assert.match(content[0].text, /Rewrite copied sentences/);
    return JSON.stringify({ excluded_names: [], full_description: rewritten });
  });
  const { data, status } = await post('/api/aso', { ...maxBody, description });
  assert.equal(status, 200);
  assert.equal(data.usage.calls, 2);
  assert.equal(data.fullDescription, rewritten);
});

test('ASO Pro Max rewrites an overlong line instead of clipping its final words', async t => {
  const long = 'Demo: guide a paper lantern through narrow stone arches and beat your highest score!';
  assert.ok(long.length > 80);
  let calls = 0;
  const post = await fixture(t, async (content, options) => {
    if (++calls === 1) return JSON.stringify({ ...draft, short_description: long, full_description: maxFull });
    assert.ok(content[0].text.includes(long));
    assert.match(content[0].text, /Drop secondary benefits/);
    assert.deepEqual(options.schema.required, ['excluded_names', 'short_description']);
    return JSON.stringify({ excluded_names: [], short_description: 'Demo: Guide a paper lantern through stone arches!' });
  });
  const { status, data } = await post('/api/aso', maxBody);
  assert.equal(status, 200);
  assert.equal(data.usage.calls, 2);
  assert.equal(data.shortDescription, 'Demo: Guide a paper lantern through stone arches!');
  assert.equal(data.fullDescription, maxFull);
});

test('ASO Pro Max corrects missing benefit blocks and keeps emoji out of the short line', async t => {
  let calls = 0;
  const post = await fixture(t, async content => {
    if (++calls === 1) return JSON.stringify({ ...draft, short_description: 'Demo: 🪁 Follow the wind.' });
    assert.match(content[0].text, /Remove emoji from the short description/);
    assert.match(content[0].text, /Use distinct benefit blocks/);
    assert.match(content[0].text, /Aim for 1400 characters/);
    return JSON.stringify({ ...draft, full_description: maxFull });
  });
  const { status, data } = await post('/api/aso', maxBody);
  assert.equal(status, 200);
  assert.equal(data.usage.calls, 2);
  assert.equal(data.fullDescription, maxFull);
  assert.equal(data.shortDescription, draft.short_description);
});

test('ASO Pro Max never adds a money disclaimer during a repetition repair', async t => {
  let calls = 0;
  const post = await fixture(t, async () => JSON.stringify(++calls === 1
    ? { ...draft, full_description: '🎯 Aim high\n' + spamText }
    : { excluded_names: [], full_description: 'Demo.\n🎯 Aim high\nAll points and rewards are virtual.' }));
  const { data, status } = await post('/api/aso', maxBody);
  assert.equal(status, 200);
  assert.equal(data.fullDescription, '🎯 Aim high\n' + spamText);
  assert.match(data.warning, /ASO Pro Max/);
});

test('ASO Pro Max manual repairs remove template copy while protecting the verbatim title and AI exclusions', async t => {
  const post = await fixture(t, async (content, options) => {
    assert.match(options.system, /ASO Pro Max/);
    assert.match(content[0].text, /Sky Run/);
    assert.doesNotMatch(content[0].text, /Preserve meaning, facts, structure/);
    return JSON.stringify({ excluded_names: [], full_description: '💎 Look closer\nA red stone lights up in Gems Fortune.' });
  });
  const { data, status } = await post('/api/fix-spam', {
    tone: maxBody.tone, appName: 'Gems Fortune', excludedNames: ['Sky Run'],
    text: '<b>Gems Fortune.</b>\n💎 Look closer\nA red stone lights up. No cashouts.'
  });
  assert.equal(status, 200);
  assert.equal(data.fixAttempts, 1);
  assert.equal(data.fullDescription, '💎 Look closer\nA red stone lights up in Gems Fortune.');
  assert.deepEqual(data.excludedNames, ['Sky Run']);
});

test('ASO Pro Max corrects a changed coin amount unit without rewriting the short line', async t => {
  let calls = 0;
  const post = await fixture(t, async (content, options) => {
    if (++calls === 1) return JSON.stringify({ ...draft, full_description: 'Demo.\n🪁 Earn 30 points.' });
    assert.deepEqual(options.schema.required, ['excluded_names', 'full_description']);
    assert.match(content[0].text, /Restore the original units for these amounts: 30 coins/);
    return JSON.stringify({ excluded_names: [], full_description: 'Demo.\n🪁 Earn 30 coins.' });
  });
  const { status, data } = await post('/api/aso', { ...maxBody, description: 'Collect 30 coins by flying. See your best score.' });
  assert.equal(status, 200);
  assert.equal(data.fullDescription, 'Demo.\n🪁 Earn 30 coins.');
  assert.equal(data.usage.calls, 2);
});

test('ASO Pro Max rejects swapped units after two attempts and accepts numbers with both units in the source', async t => {
  const post = await fixture(t, async () => JSON.stringify({ ...draft, full_description: 'Demo.\n🪁 Earn 30 coins.' }));
  const wrong = await post('/api/aso', { ...maxBody, description: 'Earn 30 points.' });
  assert.equal(wrong.status, 422);
  assert.equal(wrong.data.reason, 'units');
  assert.equal(wrong.data.fullDescription, undefined);
  const both = await post('/api/aso', { ...maxBody, description: 'Earn 30 points and 30 coins.' });
  assert.equal(both.status, 200);
  assert.equal(both.data.usage.calls, 1);
});

test('ASO Pro Max cannot trade coins for points to resolve repetitions during a manual edit', async t => {
  const prompts = [];
  const post = await fixture(t, async content => {
    prompts.push(content[0].text);
    return JSON.stringify({ excluded_names: [], full_description: 'Demo.\n🪁 Earn 30 points.' });
  });
  const text = '🪁 Earn 30 coins.\n' + spamText;
  const { data, status } = await post('/api/fix-spam', { appName: 'Demo', text, tone: maxBody.tone });
  assert.equal(status, 200);
  assert.match(prompts[0], /uses of each flagged word/);
  assert.match(prompts[1], /Restore the original units for these amounts: 30 coins/);
  assert.equal(data.fullDescription, text);
  assert.match(data.warning, /ASO Pro Max/);
});

const emptyMaxDraft = { excluded_names: [], short_description: '', full_description: '' };

test('ASO Pro Max retries the empty 66-character response with original evidence, filters and screenshot selection', async t => {
  assert.equal(JSON.stringify(emptyMaxDraft).length, 66);
  const calls = [];
  const post = await fixture(t, async (content, options) => {
    calls.push({ content, options });
    if (calls.length === 1) return JSON.stringify(emptyMaxDraft);
    return JSON.stringify({ ...draft, style_status: 'ready', full_description: maxFull, selected: [9,8,7,6,5,4,3,2] });
  });
  const { status, data } = await post('/api/aso', {
    ...maxBody, description: 'Trace a kite through the sky. Old footer: no real money.',
    screenshots: Array.from({ length: 9 }, (_, i) => ({ data: 'image' + i }))
  });
  assert.equal(status, 200);
  assert.deepEqual(data.usage, { calls: 2, limit: 2 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].content.filter(item => item.type === 'image').length, 9);
  assert.deepEqual(calls[1].content.slice(0,-1), calls[0].content);
  assert.match(calls[1].content.at(-1).text, /empty description/);
  assert.match(calls[1].options.system, /generic footer alone/);
  assert.deepEqual(calls[0].options.schema.properties.style_status.enum, ['ready', 'insufficient_details', 'incompatible']);
  assert.deepEqual(calls[1].options.schema, calls[0].options.schema);
  assert.deepEqual(data.selected, [8,7,6,5,4,3,2,1]);
  assert.equal(data.fullDescription, maxFull);
});

test('ASO Pro Max enforces first-pass exclusions and forbids a third attempt on an unsafe retry', async t => {
  let calls = 0;
  const post = await fixture(t, async content => {
    if (++calls === 1) return JSON.stringify({ ...emptyMaxDraft, excluded_names: ['Sky Path'], short_description: draft.short_description });
    assert.match(content.at(-1).text, /Sky Path/);
    return JSON.stringify({ ...draft, style_status: 'ready', full_description: maxFull + ' Sky Path.' });
  });
  const { data, status } = await post('/api/aso', maxBody);
  assert.equal(status, 422);
  assert.equal(calls, 2);
  assert.equal(data.reason, 'terms');
  assert.doesNotMatch(JSON.stringify(data), /Sky Path|shortDescription|fullDescription/);
});

test('ASO Pro Max reports empty descriptions without exceeding its call budget', async t => {
  let calls = 0;
  const post = await fixture(t, async () => { calls++; return JSON.stringify(emptyMaxDraft); });
  const { data, status } = await post('/api/aso', maxBody);
  assert.equal(calls, 2);
  assert.equal(status, 422);
  assert.equal(data.code, 'style_conflict');
  assert.equal(data.reason, 'empty');
  assert.match(data.error, /порожній опис/);
  assert.equal(data.fullDescription, undefined);
});

for (const [reason, message] of [['incompatible', /основну механіку/], ['insufficient_details', /замало даних/]]) {
  test('ASO Pro Max provides actionable feedback without retrying a declared conflict: ' + reason, async t => {
    let calls = 0;
    const post = await fixture(t, async () => {
      calls++;
      return JSON.stringify({ ...emptyMaxDraft, style_status: reason });
    });
    const { data, status } = await post('/api/aso', maxBody);
    assert.equal(calls, 1);
    assert.equal(status, 422);
    assert.equal(data.code, 'style_conflict');
    assert.equal(data.reason, reason);
    assert.match(data.error, message);
    assert.equal(data.shortDescription, undefined);
    assert.equal(data.fullDescription, undefined);
  });
}

test('ordinary ASO Pro keeps its original schema and handling of empty responses', async t => {
  let calls = 0;
  const post = await fixture(t, async (content, options) => {
    calls++;
    assert.equal(options.schema.properties.style_status, undefined);
    return JSON.stringify(emptyMaxDraft);
  });
  const { status, data } = await post();
  assert.equal(status, 502);
  assert.equal(data.code, 'invalid_response');
  assert.equal(calls, 1);
});

test('ASO Pro Max filters do not modify the original ASO Pro or TikTok styles', async t => {
  const full = 'Demo is a social casino experience. No real money.';
  const post = await fixture(t, async (content, options) => {
    assert.doesNotMatch(options.system, /ASO Pro Max/);
    return JSON.stringify({ ...draft, full_description: full });
  });
  for (const tone of ['aso_pro', 'tiktok_aso_max']) {
    const { status, data } = await post('/api/aso', { ...body, tone });
    assert.equal(status, 200);
    assert.equal(data.usage.calls, 1);
    assert.equal(data.fullDescription, full);
  }
});
