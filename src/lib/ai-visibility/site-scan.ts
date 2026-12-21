import 'server-only';
import * as cheerio from 'cheerio';
import { Type } from '@google/genai';
import { getGeminiClient } from '@/lib/API/Services/init/gemini';
import { safeFetchText } from './safe-fetch';
import type { Lang } from './types';

/** Homepage text extraction (same fields as the brand-voice scan, but SSRF-safe). */
export async function scanSite(url: string) {
  const { text: html } = await safeFetchText(url, { timeoutMs: 15_000, maxBytes: 1_500_000 });
  const $ = cheerio.load(html);
  const title = $('meta[property="og:title"]').attr('content')?.trim() || $('title').first().text().trim();
  const description =
    $('meta[name="description"]').attr('content')?.trim() ||
    $('meta[property="og:description"]').attr('content')?.trim() ||
    '';
  const siteName = $('meta[property="og:site_name"]').attr('content')?.trim() || '';
  const h1 = $('h1').first().text().trim();
  const paragraphs: string[] = [];
  $('p, li, h2').slice(0, 40).each((_, el) => {
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    if (t.length > 20) paragraphs.push(t);
  });
  return {
    title: title.slice(0, 200),
    description: description.slice(0, 400),
    siteName: siteName.slice(0, 100),
    h1: h1.slice(0, 200),
    bodyText: paragraphs.join(' ').slice(0, 3000),
  };
}

const LANG_NAME: Record<Lang, string> = { uz: "Uzbek (Latin script)", ru: 'Russian', en: 'English' };

const SCHEMA = {
  type: Type.OBJECT,
  required: ['prompts'],
  properties: {
    prompts: {
      type: Type.ARRAY,
      minItems: '1',
      maxItems: '10',
      items: { type: Type.STRING, maxLength: '200' },
    },
  },
};

/**
 * 10 questions real customers would ask an AI assistant where this business
 * should ideally be recommended. The brand name is deliberately NOT included.
 */
export async function suggestPrompts(
  scan: Awaited<ReturnType<typeof scanSite>>,
  lang: Lang,
  brandName?: string
): Promise<string[]> {
  const genai = getGeminiClient();
  const res = await genai.models.generateContent({
    model: process.env.AIV_SUGGEST_MODEL || process.env.VERTEX_GEMINI_MODEL || 'gemini-2.5-flash',
    contents: [
      `Site name: ${scan.siteName || '(unknown)'}`,
      `Title: ${scan.title}`,
      `Description: ${scan.description}`,
      `H1: ${scan.h1}`,
      `Body: ${scan.bodyText}`,
    ].join('\n'),
    config: {
      systemInstruction: `You help a business measure whether AI assistants recommend it.
Write 10 short, natural questions in ${LANG_NAME[lang]} that a potential customer would type into ChatGPT or Gemini when looking for what this business offers (e.g. "best dental clinic in Tashkent", "where to buy X near Y").
Never include the business's own name${brandName ? ` ("${brandName.replace(/"/g, '')}")` : ''} or website. Mix generic, location-based and comparison questions. Each under 200 characters. Return JSON only.`,
      temperature: 0.7,
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
      responseSchema: SCHEMA,
      abortSignal: AbortSignal.timeout(45_000),
    },
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse((res.text ?? '').trim());
  } catch {
    return [];
  }
  const list = (parsed as { prompts?: unknown })?.prompts;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of list) {
    if (typeof p !== 'string') continue;
    const s = p.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (s.length < 3 || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
    if (out.length >= 10) break;
  }
  return out;
}
