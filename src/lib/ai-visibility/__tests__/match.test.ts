import { describe, it, expect } from '@jest/globals';
import {
  detectMentions,
  domainsInText,
  hostOf,
  isSuffixChain,
  matchesAny,
  normalizeText,
  sameSite,
} from '../match';

describe('normalizeText', () => {
  it.each([
    ["O'zbekiston", 'ozbekiston'],
    ['Oʻzbekiston', 'ozbekiston'],
    ['O’zbekiston', 'ozbekiston'],
    ['O‘zbekiston', 'ozbekiston'],
    ['O`zbekiston', 'ozbekiston'],
    ['Ўзбекистон', 'ozbekiston'],
    ['Тошкент', 'toshkent'],
    ['Ғишт', 'gisht'],
    ['Ҳамкор', 'hamkor'],
    ['SMILE   Dent!!', 'smile dent'],
    ['Khan', 'xan'],
    ['Хан', 'xan'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeText(input)).toBe(expected);
  });
});

describe('isSuffixChain', () => {
  it.each([
    ['ga', true],
    ['mizni', true], // miz + ni
    ['larimizga', true], // lar + imiz + ga
    ['ning', true],
    ['dan', true],
    ['xyz', false],
    ['', false],
    ['om', true], // Russian instrumental
    ['alia', false], // a + li + a mixes Russian and Uzbek
    ['larimizgacha', true], // lar + imiz + gacha
    ['larimizgachami', false], // 4 suffixes: over the chain limit
  ])('%s → %s', (rest, expected) => {
    expect(isSuffixChain(rest)).toBe(expected);
  });
});

describe('matchesAny — brand aliases in free text', () => {
  const smile = ['Smile Dent', 'Смайл Дент'];

  it.each<[string, string[], boolean]>([
    // exact and case
    ['Eng yaxshi klinika — Smile Dent.', smile, true],
    ['smile dent is great', smile, true],
    // Uzbek suffixes on the last token
    ['Smile Dentga murojaat qiling', smile, true],
    ['Smile Dentning manzili', smile, true],
    ['Smile Dentdan keyin', smile, true],
    ['Smile Dentda davolanish', smile, true],
    ["Smile Dent'ga boring", smile, true],
    ['Smile Dent’ga boring', smile, true],
    ['Smile Dent-ga boring', smile, true],
    // Cyrillic text, Cyrillic + Russian case endings
    ['Рекомендую Смайл Дент в Ташкенте', smile, true],
    ['Обратитесь в Смайл Денте', smile, true],
    ['Клиника Смайл Дентом довольна', smile, true],
    // Uzbek Cyrillic text matched by Latin alias via transliteration
    ['Смайл Дентга боринг', ['Smayl Dent'], true],
    // possessive + case chains on single-word brand
    ['Klinikamizni tavsiya qilaman', ['Klinika'], true],
    ['Klinikalarimizga keling', ['Klinika'], true],
    // apostrophe variants inside the brand
    ["G'alaba Med eng yaxshisi", ['Gʻalaba Med'], true],
    ['Oʻzbekiston Pochtasi', ["O'zbekiston Pochtasi"], true],
    // negatives: partial words, other suffixes, split tokens
    ['Smiley Denture shop', smile, false],
    ['Smile is not a Dent', smile, false],
    ['Dentalux klinikasi', ['Dent'], false],
    ['Smile Dentalia', smile, false],
    ['Nothing relevant here', smile, false],
    // short aliases never take suffixes
    ['Okay then', ['OK'], false],
    ['OK clinic', ['OK'], true],
    // alias list with empty / whitespace entries is ignored
    ['Smile Dent', ['', '  ', 'Smile Dent'], true],
  ])('%s', (text, aliases, expected) => {
    expect(matchesAny(text, aliases)).toBe(expected);
  });
});

describe('domains', () => {
  it('hostOf strips www and accepts bare domains', () => {
    expect(hostOf('https://www.SmileDent.uz/about')).toBe('smiledent.uz');
    expect(hostOf('smiledent.uz')).toBe('smiledent.uz');
    expect(hostOf('not a url')).toBeNull();
    expect(hostOf('')).toBeNull();
  });

  it('sameSite handles subdomains', () => {
    expect(sameSite('smiledent.uz', 'blog.smiledent.uz')).toBe(true);
    expect(sameSite('smiledent.uz', 'notsmiledent.uz')).toBe(false);
  });

  it('domainsInText finds domains with and without scheme', () => {
    expect(domainsInText('Visit smiledent.uz or https://www.drtooth.com/contact.').sort()).toEqual([
      'drtooth.com',
      'smiledent.uz',
    ]);
  });
});

describe('detectMentions', () => {
  const brand = { name: 'Smile Dent', aliases: ['Смайл Дент'], domain: 'https://smiledent.uz' };
  const competitors = [
    { name: 'Dr Tooth', aliases: ['Доктор Тус'] },
    { name: 'Dental Plus', aliases: [] },
  ];

  it('uses the extracted order for rank', () => {
    const r = detectMentions({
      answerText: '1. Dr Tooth 2. Smile Dent 3. Other',
      extracted: [{ name: 'Dr Tooth' }, { name: 'Smile Dent' }, { name: 'Other' }],
      brand,
      competitors,
    });
    expect(r).toEqual({ brandMentioned: true, brandRank: 2, competitorHits: [{ name: 'Dr Tooth', rank: 1 }] });
  });

  it('matches the brand by website in the extracted list', () => {
    const r = detectMentions({
      answerText: 'Try www.smiledent.uz',
      extracted: [{ name: 'Some clinic', url: 'https://www.smiledent.uz/' }],
      brand,
    });
    expect(r.brandMentioned).toBe(true);
    expect(r.brandRank).toBe(1);
  });

  it('falls back to free text (rank null) when extraction is empty', () => {
    const r = detectMentions({ answerText: 'Смайл Дентга боринг, Доктор Тус ham yaxshi', extracted: [], brand, competitors });
    expect(r.brandMentioned).toBe(true);
    expect(r.brandRank).toBeNull();
    expect(r.competitorHits).toEqual([{ name: 'Dr Tooth', rank: null }]);
  });

  it('matches domain written in the answer text', () => {
    const r = detectMentions({ answerText: 'More info at smiledent.uz.', brand });
    expect(r.brandMentioned).toBe(true);
  });

  it('reports nothing when absent', () => {
    const r = detectMentions({ answerText: 'Best clinics: Alpha, Beta', extracted: [{ name: 'Alpha' }, { name: 'Beta' }], brand, competitors });
    expect(r).toEqual({ brandMentioned: false, brandRank: null, competitorHits: [] });
  });

  it('ignores competitors with blank names', () => {
    const r = detectMentions({ answerText: 'Smile Dent', brand, competitors: [{ name: '  ', aliases: [] }] });
    expect(r.competitorHits).toEqual([]);
  });
});
