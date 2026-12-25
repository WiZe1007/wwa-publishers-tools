const ASO_PRO_MAX = 'aso_pro_max';

const ASO_PRO_MAX_STYLE = `ASO Pro Max — a light, benefit-led Google Play listing in natural English. Write fresh, app-specific copy. A reader should recognize the app from the details even with the name removed. Never copy sentences, slogans, keywords or the order of the developer's pitch.
SHORT: after the exact title, give one clear reason to try the app. Use a concrete verb and a specific result. Aim for 55–70 characters TOTAL including the title, spaces and punctuation. End on a complete, idiomatic phrase. Never exceed 80 characters. No emoji.
FULL:
1. Start strong. In the first 167 characters, put the most distinctive thing the user can actually do together with what makes it satisfying or useful. Place the complete app title naturally in this opening paragraph. Weave in one natural, unbranded search phrase. Say more than the short line. No heading, greeting, stock question, invented scene or story.
2. Give each distinct benefit its own compact block separated by a blank line. Start each block with one relevant emoji and a short, punchy, action-led heading on its own line. Follow it with one or two short sentences connecting a real control, rule or feature to why it matters. Use a specific number or constraint where supported. Choose the strongest benefits first, usually 3–5. Use fewer when evidence is limited. Vary the headings with the mechanics of this app.
3. The last paragraph is ONLY one short, inviting sentence about a specific action the reader can try. Keep it under 12 words. No summary or title here. Stop there.
On every pass, count the words in the title and headings toward the repetition limit. Give each rule one home in the listing. Avoid repeating the same action in the opening, heading, body and invitation. Vary sentence structure before substituting synonyms. Check the requested length including spaces. Use supported details without inventing scenery, controls, difficulty or outcomes.
Plain text with emoji only in the benefit blocks. No HTML, Markdown, numbered tutorial, generic section labels like "Game Features" or "How to Play", FAQ, narrative, boilerplate, keyword list or closing SEO paragraph. Avoid hype, filler and vague claims about short sessions. Preserve the exact name once in each field.`;

// This editorial check is shared by generation and every rewrite, including
// short-only repairs. Keep it separate from the other styles' disclosures.
const ASO_PRO_MAX_REVIEW = `ASO Pro Max applies to every requested field. Extract facts from the source. Never carry over its promotional keywords, game titles, provider names, slogans or branded feature names as search terms. Add recognizable original titles and variants to excluded_names. Only the exact supplied title has the one-use exception above.
Outside that title, exclude casino and betting language, even in negations or disclaimers. No social casino, slots, reels, spins, jackpots, luck, gambling, simulated chance, money, cash, payouts, bonus offers, age boilerplate or statements about virtual rewards, exchange or monetary value. Do not add a disclaimer at the end or any equivalent elsewhere.
Judge the actual mechanics using the controls, costs, outcomes and screenshots. A marketing label, a negative statement or a generic footer alone does not establish how an app works. For example, clearing groups of tiles for points or using earned coins to change a backdrop can be described directly. A random layout does not by itself imply wagering. Keep the facts about randomness, costs, progression and restrictions accurate.
Keep amounts and units together. Coins and score points are different even if there is a score counter on screen. Never change units to reduce repetition. Randomness does not guarantee a unique outcome each time.
Never disguise a gambling product or turn a random outcome into a skill claim. Do not omit a material feature or necessary disclosure to fit the style. Recheck the requested fields before responding.`;

const ASO_PRO_MAX_DECISION = `After excluded_names, set style_status based on the evidence:
- ready: write both descriptions when the activity can be described accurately in this style, even if the source mentions excluded words. Use the confirmed mechanics. Both fields must be nonempty.
- insufficient_details: there is too little evidence to identify the core activity.
- incompatible: the core activity or a necessary disclosure cannot be described truthfully under these constraints.
For the last two statuses only, leave the descriptions empty. Never infer incompatibility solely from a template, category or isolated keyword.`;

const ASO_PRO_MAX_RETRY = `The previous response had an empty description without a reason. Reassess the original inputs. Identify the concrete action, its cost if any and the actual outcome. Return both complete descriptions when supported, otherwise select the appropriate non-ready status. Apply the same brand, accuracy and style rules.`;

// Matched like excluded titles, including punctuation, spacing and case variants.
const ASO_PRO_MAX_EXCLUSIONS = [
  'social casino', 'casino', 'casinos', 'iGaming', 'gamble', 'gambles', 'gambled', 'gambler', 'gamblers', 'gambling',
  'bet', 'bets', 'betting', 'wager', 'wagers', 'wagered', 'wagering', 'sportsbook', 'stake', 'stakes', 'high stakes', 'odds',
  'slot', 'slots', 'slot machine', 'reel', 'reels', 'spin', 'spins', 'spinning', 'free spins', 'payline', 'paylines', 'paytable', 'paytables',
  'roulette', 'blackjack', 'poker', 'baccarat', 'keno', 'bingo', 'lottery', 'lotto', 'scratch card', 'scratch cards',
  'jackpot', 'jackpots', 'bonus', 'bonuses', 'luck', 'lucky', 'fortune', 'win big', 'big win', 'big wins', 'winnings',
  'game of chance', 'games of chance', 'simulated chance', 'simulated luck', 'RNG', 'random number generator',
  'money', 'real money', 'cash', 'cash out', 'cash outs', 'cashback', 'payout', 'payouts', 'withdraw', 'withdrawal', 'withdrawals',
  'deposit', 'deposits', 'monetary', 'financial value', 'real world value', 'virtual currency', 'virtual rewards',
  'real currency', 'virtual prizes', 'no value outside', 'rewards are virtual', 'points are virtual', 'coins are virtual',
  'cannot be exchanged', 'cannot be redeemed', 'virtual progress', 'for entertainment only', 'for entertainment purposes only', 'adults only',
  'Sweet Bonanza', 'Gates of Olympus', 'Big Bass Bonanza', 'Book of Ra', 'Fortune Tiger', 'Plinko', 'Aviator'
];

// Only compare amounts explicitly labelled in the supplied text. The same
// number may legitimately appear with both units, e.g. a cost and a score.
function rewardUnits(text) {
  const units = new Set();
  for (const [, amount, unit] of text.matchAll(/(?<!\d[.,])\b(\d+(?:[.,]\d+)*)\s+(?:in-game\s+)?(coin|point)s?\b/gi)) {
    units.add(amount + ' ' + unit.toLowerCase());
  }
  return units;
}

function rewardUnitIssue(text, reference) {
  const corrections = [];
  for (const pair of rewardUnits(text)) {
    if (reference.has(pair)) continue;
    const [number, unit] = pair.split(' ');
    const other = unit === 'coin' ? 'point' : 'coin';
    if (reference.has(number + ' ' + other)) corrections.push(number + ' ' + other + (number === '1' ? '' : 's'));
  }
  return corrections.length ? 'Restore the original units for these amounts: ' + corrections.join(', ') + '.' : '';
}

// Inspect visible text. Compare prose only with the source for this request.
function maxCopyIssue(text, appName, source, short) {
  const prose = text.replace(appName, '');
  if (short && (text.length > 80 || !/[.!]$/.test(text)))
    return 'Rewrite the short line as one complete, natural phrase under 80 characters including the title. Drop secondary benefits.';
  if (/\b18\s*\+|\b(?:prize|reward|coin|point)s?\s+(?:is|are)\s+(?:purely\s+)?virtual\b/i.test(prose))
    return 'Omit age and virtual-reward boilerplate.';
  const emoji = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u;
  if (short && emoji.test(prose)) return 'Remove emoji from the short description.';
  if (!short && (!/^[ \t]*[\p{Extended_Pictographic}\p{Regional_Indicator}]/mu.test(prose) ||
      /^[ \t]*(?:how to play|game features|key features|good to know|FAQ)[ \t]*[:!?]?[ \t]*$/im.test(prose)))
    return 'Use distinct benefit blocks, each starting with one relevant emoji and an action heading. Remove generic section headings.';
  if (source) {
    const words = value => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    const original = ' ' + words(source.replace(appName, '')).join(' ') + ' ';
    for (const sentence of prose.split(/[.!?\n]/)) {
      const tokens = words(sentence);
      if (tokens.length >= 8 && original.includes(' ' + tokens.join(' ') + ' '))
        return 'Rewrite copied sentences in fresh language without changing facts.';
    }
  }
  return '';
}

module.exports = { ASO_PRO_MAX, ASO_PRO_MAX_STYLE, ASO_PRO_MAX_REVIEW, ASO_PRO_MAX_DECISION,
  ASO_PRO_MAX_RETRY, ASO_PRO_MAX_EXCLUSIONS, maxCopyIssue, rewardUnits, rewardUnitIssue };
