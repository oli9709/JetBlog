import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AiVisibilityRunT } from '@/lib/types/supabase';
import { tg } from './i18n';
import { summarizeAnswers, type AnswerForStats, type RunSummary } from './stats';
import { escapeHtml, sendTelegramMessage } from './telegram';

const ANSWER_COLS = 'provider, brand_mentioned, brand_rank, competitor_hits, cited_urls, error';

const PROVIDER_LABEL: Record<string, string> = {
  openai: 'ChatGPT',
  gemini: 'Gemini',
  anthropic: 'Claude',
  perplexity: 'Perplexity',
};

const pct = (n: number) => `${Math.round(n * 100)}%`;

export interface ReportInput {
  lang: string | null | undefined;
  brand: string;
  isDemo: boolean;
  current: RunSummary;
  previous: RunSummary | null;
  dashboardUrl: string | null;
}

/** Pure: builds the Telegram HTML message. */
export function buildReportMessage(input: ReportInput): string {
  const { lang, current, previous } = input;
  const lines: string[] = [`📊 <b>${escapeHtml(tg(lang, 'title', { brand: input.brand }))}</b>`];
  if (input.isDemo) lines.push(`<i>${escapeHtml(tg(lang, 'demo'))}</i>`);
  lines.push('');

  if (current.mentionRate === null) {
    lines.push(escapeHtml(tg(lang, 'noAnswers')));
  } else {
    lines.push(`<b>${escapeHtml(tg(lang, 'mentionRate', { rate: pct(current.mentionRate) }))}</b>`);
    if (previous?.mentionRate != null) {
      const diff = Math.round((current.mentionRate - previous.mentionRate) * 100);
      const delta = `${diff > 0 ? '▲ +' : diff < 0 ? '▼ ' : '= '}${diff} pp`;
      lines.push(escapeHtml(tg(lang, 'delta', { delta })));
    } else {
      lines.push(escapeHtml(tg(lang, 'noPrevious')));
    }

    const providers = Object.entries(current.byProvider);
    if (providers.length) {
      lines.push('', `<b>${escapeHtml(tg(lang, 'providers'))}</b>`);
      for (const [p, s] of providers) lines.push(`• ${escapeHtml(PROVIDER_LABEL[p] ?? p)}: ${pct(s.mentionRate)}`);
    }

    const top = current.competitorShare[0];
    if (top) {
      lines.push('', escapeHtml(tg(lang, 'topCompetitor', { name: top.name, rate: pct(top.share) })));
    }

    const domains = current.topDomains.slice(0, 3);
    if (domains.length) {
      lines.push('', `<b>${escapeHtml(tg(lang, 'topDomains'))}</b>`);
      for (const d of domains) lines.push(`• ${escapeHtml(d.domain)} (${d.count})`);
    }
  }

  lines.push('', `<i>${escapeHtml(tg(lang, 'sampled'))}</i>`);
  if (input.dashboardUrl) {
    lines.push(`<a href="${escapeHtml(input.dashboardUrl)}">${escapeHtml(tg(lang, 'open'))}</a>`);
  }
  return lines.join('\n');
}

async function loadSummary(db: SupabaseClient, runId: string): Promise<RunSummary> {
  const { data, error } = await db.from('ai_answers').select(ANSWER_COLS).eq('run_id', runId);
  if (error) throw new Error(`load answers: ${error.message}`);
  return summarizeAnswers((data ?? []) as AnswerForStats[]);
}

/**
 * Sends the report for a completed run to the owner's private Telegram chat.
 * Idempotent via ai_visibility_runs.report_sent_at. Service-role client only.
 */
export async function sendRunReport(db: SupabaseClient, runId: string): Promise<'sent' | 'skipped' | 'failed'> {
  // Claim the report atomically so concurrent completions cannot double-send.
  const { data: claimed, error: claimErr } = await db
    .from('ai_visibility_runs')
    .update({ report_sent_at: new Date().toISOString() })
    .eq('id', runId)
    .eq('status', 'completed')
    .is('report_sent_at', null)
    .select('*')
    .maybeSingle<AiVisibilityRunT>();
  if (claimErr) throw new Error(`claim report: ${claimErr.message}`);
  if (!claimed) return 'skipped';
  const run = claimed;

  const { data: site } = await db.from('sites').select('id, user_id').eq('id', run.site_id).maybeSingle();
  if (!site) return 'skipped';
  const [{ data: profile }, { data: brand }] = await Promise.all([
    db.from('profiles').select('telegram_owner_chat_id, preferred_locale').eq('id', site.user_id).maybeSingle(),
    db.from('ai_brand_profiles').select('brand_name').eq('site_id', run.site_id).maybeSingle(),
  ]);
  const chatId = profile?.telegram_owner_chat_id as string | null | undefined;
  if (!chatId) return 'skipped';

  const current = await loadSummary(db, run.id);
  const { data: prevRun } = await db
    .from('ai_visibility_runs')
    .select('id')
    .eq('site_id', run.site_id)
    .eq('status', 'completed')
    .eq('is_demo', false)
    .lt('run_week', run.run_week)
    .order('run_week', { ascending: false })
    .limit(1)
    .maybeSingle();
  const previous = prevRun ? await loadSummary(db, prevRun.id as string) : null;

  const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? '').replace(/\/$/, '');
  const message = buildReportMessage({
    lang: profile?.preferred_locale as string | undefined,
    brand: (brand?.brand_name as string | undefined) ?? '',
    isDemo: run.is_demo,
    current,
    previous,
    dashboardUrl: /^https:\/\//.test(appUrl) ? `${appUrl}/dashboard/ai-visibility?siteId=${run.site_id}` : null,
  });

  const ok = await sendTelegramMessage(chatId, message);
  if (!ok) {
    // Release the claim so a later retry may send it.
    await db.from('ai_visibility_runs').update({ report_sent_at: null }).eq('id', run.id);
    return 'failed';
  }
  return 'sent';
}
