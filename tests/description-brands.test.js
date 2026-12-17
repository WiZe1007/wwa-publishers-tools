const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createBrandCheck } = require('../lib/description-brands');

test('checks rendered text across tags, entities, punctuation and Unicode variants', () => {
  const check = createBrandCheck('Lake Scene');
  for (const [text, expected] of [
    ['Ready to try ice fishing against the clock?', 'Ice Fishing'],
    ['<b>ICE</b>&nbsp;<i>FiShInG</i>', 'Ice Fishing'],
    ['ＩＣＥ-ＦＩＳＨＩＮＧ', 'Ice Fishing'],
    ['Iсе Fіshing', 'Ice Fishing'], // Cyrillic lookalikes
    ['Tower\u200bRush2', 'Tower Rush'],
    ['To<b>wer</b>&#x2014;RUSH™', 'Tower Rush'],
    ['Chicken\nROAD', 'Chicken Road'],
    ['C h i c k e n_Road', 'Chicken Road'],
    ['ChickenRoad', 'Chicken Road']
  ]) assert.deepEqual(check.inspect('Lake Scene: ' + text).matches, [expected], text);
  for (const text of ['Practice fishing.', 'Fish through the ice.', 'Rush to the tower.', 'Chicken crosses a road.'])
    assert.ok(check.inspect('Lake Scene: ' + text).valid, text);
});

test('the exception covers just one exact title, irrespective of highlighted words', () => {
  const check = createBrandCheck('My Game 2');
  check.include(['My Game']);
  assert.ok(check.inspect('Play <b>My</b> Game 2!').valid);
  for (const text of ['My Game 20', 'My Game', 'MY GAME 2', 'My Game 2 and My Game 2', 'My Game 2. Try MyGame.'])
    assert.equal(check.inspect(text).valid, false, text);
  assert.equal(check.inspect('Start in My Game 2', { short: true }).missingTitle, true);
  assert.equal(check.inspect('My Game 2: Stack floors!', { short: true }).valid, true);
});

test('a title exception cannot consume an overlapping brand or exempt other requests', () => {
  const left = createBrandCheck('Tower');
  const right = createBrandCheck('Rush');
  assert.equal(left.inspect('Tower Rush').valid, false);
  assert.equal(right.inspect('Tower Rush').valid, false);
  left.include(['Skyline Run']);
  assert.equal(left.inspect('Tower: Try Skyline Run.').valid, false);
  assert.equal(right.inspect('Rush: Try Skyline Run.').valid, true);
});
