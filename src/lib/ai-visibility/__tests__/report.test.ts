import { describe, it, expect } from '@jest/globals';
import { buildReportMessage } from '../report';
import { summarizeAnswers } from '../stats';
import { createLinkToken, escapeHtml, hashLinkToken, isValidLinkToken } from '../telegram';
import { isPrivateIp } from '../safe-fetch';

describe('summarizeAnswers', () => {
  const rows = [
    { provider: 'openai', brand_mentioned: true, brand_rank: 2, competitor_hits: [{ name: 'Dr Tooth', rank: 1 }], cited_urls: ['https://www.maps.uz/a', 'https://maps.uz/b'] },
    { provider: 'openai', brand_mentioned: false, competitor_hits: [{ name: 'Dr Tooth', rank: 1 }], cited_urls: ['https://top.uz/x'] },
    { provider: 'gemini', brand_mentioned: true, brand_rank: 1, competitor_hits: [], cited_urls: ['https://maps.uz/c'] },
    { provider: 'gemini', brand_mentioned: false, error: 'timeout', cited_urls: ['https://ignored.uz'] },
  ];

  it('excludes failed answers and aggregates rates, ranks, competitors, domains', () => {
    const s = summarizeAnswers(rows);
    expect(s.answers).toBe(3);
    expect(s.failed).toBe(1);
    expect(s.mentionRate).toBeCloseTo(0.6667, 4);
    expect(s.avgRank).toBe(1.5);
    expect(s.byProvider).toEqual({ openai: { answers: 2, mentionRate: 0.5 }, gemini: { answers: 1, mentionRate: 1 } });
    expect(s.competitorShare).toEqual([{ name: 'Dr Tooth', share: 0.6667 }]);
    expect(s.topDomains[0]).toEqual({ domain: 'maps.uz', count: 2 }); // counted once per answer
    expect(s.topDomains.find((d) => d.domain === 'ignored.uz')).toBeUndefined();
  });

  it('empty input gives null rates', () => {
    expect(summarizeAnswers([]).mentionRate).toBeNull();
  });
});

describe('buildReportMessage', () => {
  const current = summarizeAnswers([
    { provider: 'openai', brand_mentioned: true, competitor_hits: [{ name: '<b>Evil</b>', rank: 1 }], cited_urls: ['https://maps.uz'] },
    { provider: 'gemini', brand_mentioned: false, cited_urls: [] },
  ]);
  const previous = summarizeAnswers([{ provider: 'openai', brand_mentioned: false }]);

  it('includes rate, delta, providers, competitor and escapes HTML', () => {
    const msg = buildReportMessage({ lang: 'en', brand: 'Smile & Dent', isDemo: false, current, previous, dashboardUrl: 'https://app.jetblog.app/dashboard/ai-visibility?siteId=1' });
    expect(msg).toContain('Smile &amp; Dent');
    expect(msg).toContain('50%');
    expect(msg).toContain('+50 pp');
    expect(msg).toContain('ChatGPT: 100%');
    expect(msg).toContain('&lt;b&gt;Evil&lt;/b&gt;');
    expect(msg).not.toContain('<b>Evil</b>');
    expect(msg).toContain('maps.uz');
    expect(msg).toContain('href="https://app.jetblog.app/dashboard/ai-visibility?siteId=1"');
  });

  it('is localized and handles first run / no answers', () => {
    expect(buildReportMessage({ lang: 'ru', brand: 'X', isDemo: true, current, previous: null, dashboardUrl: null })).toContain('Первая проверка');
    expect(buildReportMessage({ lang: 'uz', brand: 'X', isDemo: false, current: summarizeAnswers([]), previous: null, dashboardUrl: null })).toContain('muvaffaqiyatli javob yo');
  });
});

describe('telegram link tokens', () => {
  it('creates 32-hex tokens and stores only a sha256 hash', () => {
    const { token, hash } = createLinkToken();
    expect(isValidLinkToken(token)).toBe(true);
    expect(hash).toHaveLength(64);
    expect(hash).toBe(hashLinkToken(token));
    expect(hash).not.toContain(token);
  });

  it('rejects malformed tokens', () => {
    for (const t of ['', 'abc', 'Z'.repeat(32), `${'a'.repeat(32)}x`, '../../etc']) expect(isValidLinkToken(t)).toBe(false);
  });

  it('escapeHtml', () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  });
});

describe('isPrivateIp (SSRF guard)', () => {
  it.each([
    ['127.0.0.1', true], ['10.1.2.3', true], ['172.16.0.1', true], ['172.31.255.255', true], ['172.32.0.1', false],
    ['192.168.1.1', true], ['169.254.169.254', true], ['100.64.0.1', true], ['0.0.0.0', true], ['8.8.8.8', false],
    ['::1', true], ['fe80::1', true], ['fd00::1', true], ['::ffff:127.0.0.1', true], ['::ffff:8.8.8.8', false],
    ['2a00:1450:4001::1', false], ['not-an-ip', true],
  ])('%s → %s', (ip, expected) => {
    expect(isPrivateIp(ip)).toBe(expected);
  });
});
