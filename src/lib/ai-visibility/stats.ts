import { hostOf } from './match';
import type { CompetitorHit, ProviderName } from './types';

/** Pure aggregation over stored answers. Failed answers (error set) are excluded. */

export interface AnswerForStats {
  provider: ProviderName | string;
  brand_mentioned: boolean;
  brand_rank?: number | null;
  competitor_hits?: CompetitorHit[] | null;
  cited_urls?: string[] | null;
  error?: string | null;
}

export interface RunSummary {
  answers: number;
  failed: number;
  mentionRate: number | null;
  avgRank: number | null;
  byProvider: Record<string, { answers: number; mentionRate: number }>;
  competitorShare: Array<{ name: string; share: number }>;
  topDomains: Array<{ domain: string; count: number }>;
}

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

export function summarizeAnswers(rows: AnswerForStats[], topDomainCount = 10): RunSummary {
  const ok = rows.filter((r) => !r.error);
  const failed = rows.length - ok.length;

  const mentioned = ok.filter((r) => r.brand_mentioned).length;
  const ranks = ok.map((r) => r.brand_rank).filter((r): r is number => typeof r === 'number');

  const byProvider: RunSummary['byProvider'] = {};
  for (const r of ok) {
    const p = (byProvider[r.provider] ??= { answers: 0, mentionRate: 0 });
    p.answers++;
    if (r.brand_mentioned) p.mentionRate++;
  }
  for (const p of Object.values(byProvider)) p.mentionRate = round4(p.mentionRate / p.answers);

  const comp = new Map<string, number>();
  for (const r of ok) {
    const names = new Set((r.competitor_hits ?? []).map((h) => h?.name).filter(Boolean));
    for (const n of Array.from(names)) comp.set(n, (comp.get(n) ?? 0) + 1);
  }
  const competitorShare = Array.from(comp.entries())
    .map(([name, hits]) => ({ name, share: round4(hits / ok.length) }))
    .sort((a, b) => b.share - a.share || a.name.localeCompare(b.name));

  const domains = new Map<string, number>();
  for (const r of ok) {
    const seen = new Set<string>();
    for (const u of r.cited_urls ?? []) {
      const h = hostOf(u);
      if (h && !seen.has(h)) {
        seen.add(h);
        domains.set(h, (domains.get(h) ?? 0) + 1);
      }
    }
  }
  const topDomains = Array.from(domains.entries())
    .map(([domain, count]) => ({ domain, count }))
    .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain))
    .slice(0, topDomainCount);

  return {
    answers: ok.length,
    failed,
    mentionRate: ok.length ? round4(mentioned / ok.length) : null,
    avgRank: ranks.length ? Math.round((ranks.reduce((a, b) => a + b, 0) / ranks.length) * 100) / 100 : null,
    byProvider,
    competitorShare,
    topDomains,
  };
}
