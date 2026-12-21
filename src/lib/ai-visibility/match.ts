/**
 * Deterministic brand / competitor matcher. Pure: no I/O, no env.
 *
 * Normalisation (applied to both the alias and the answer text):
 *   - NFKC + lowercase
 *   - apostrophe variants (ʻ ʼ ' ’ ‘ ` ´ ′) removed, so o'/oʻ/o' all → "o"
 *   - Uzbek / Russian Cyrillic transliterated to Uzbek Latin
 *   - "kh" → "x" (Russian-style Latin vs Uzbek x)
 *   - every other non letter/digit → space
 * Matching is token based: alias tokens must appear consecutively; the last
 * token may carry a chain of Uzbek / Russian grammatical suffixes
 * ("Smile Dentga", "Klinikamizni", "Смайл Денте").
 */

import type { CompetitorHit, DetectionResult, ExtractedBusiness } from './types';

const APOSTROPHES = /[\u02BB\u02BC\u0027\u2019\u2018\u0060\u00B4\u2032\u02B9\u02BF]/g;

const CYR_TO_LAT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z', и: 'i',
  й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'x', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: '', ы: 'i', ь: '',
  э: 'e', ю: 'yu', я: 'ya', ў: 'o', қ: 'q', ғ: 'g', ҳ: 'h', і: 'i', ї: 'yi', є: 'ye',
};

export function transliterate(s: string): string {
  let out = '';
  for (const ch of s) out += CYR_TO_LAT[ch] ?? ch;
  return out;
}

export function normalizeText(s: string): string {
  return transliterate(s.normalize('NFKC').toLowerCase().replace(APOSTROPHES, ''))
    .replace(/kh/g, 'x')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function tokenize(s: string): string[] {
  const n = normalizeText(s);
  return n ? n.split(' ') : [];
}

/**
 * Grammatical suffixes (already normalised: no apostrophes, Latin script).
 * Uzbek suffixes may chain (agglutination: "klinika+miz+ni"); a Russian case
 * ending is a single ending on its own ("Денте", "Дентом"). Not mixing the two
 * keeps "Dentalia" (a+li+a) from matching "Dent".
 */
const UZ_SUFFIXES = new Set([
  'lar', 'im', 'm', 'ing', 'ng', 'i', 'si', 'imiz', 'miz', 'ingiz', 'ngiz', 'lari',
  'ni', 'ning', 'ga', 'ka', 'qa', 'da', 'ta', 'dan', 'tan', 'dagi', 'tagi', 'gacha',
  'cha', 'day', 'dek', 'niki', 'gi', 'ki', 'mi', 'chi', 'u', 'yu', 'lik', 'li', 'dir',
]);
const RU_ENDINGS = new Set([
  'a', 'e', 'i', 'u', 'y', 'om', 'em', 'oy', 'ey', 'ov', 'ev', 'am', 'ami', 'ax', 'ya', 'yu', 'yom', 'ye',
]);

const MAX_SUFFIX_CHAIN = 3;
/** Shorter alias tokens only match exactly (avoids "ok" + "a" style noise). */
const MIN_STEM_FOR_SUFFIX = 3;

function isUzChain(rest: string, depth: number): boolean {
  if (rest === '') return depth > 0;
  if (depth >= MAX_SUFFIX_CHAIN) return false;
  for (let len = Math.min(5, rest.length); len >= 1; len--) {
    if (UZ_SUFFIXES.has(rest.slice(0, len)) && isUzChain(rest.slice(len), depth + 1)) return true;
  }
  return false;
}

/** True when `rest` is 1..3 chained Uzbek suffixes, or exactly one Russian ending. */
export function isSuffixChain(rest: string): boolean {
  if (!rest) return false;
  return RU_ENDINGS.has(rest) || isUzChain(rest, 0);
}

function tokenMatches(textTok: string, aliasTok: string, allowSuffix: boolean): boolean {
  if (textTok === aliasTok) return true;
  if (!allowSuffix || aliasTok.length < MIN_STEM_FOR_SUFFIX) return false;
  if (!textTok.startsWith(aliasTok)) return false;
  return isSuffixChain(textTok.slice(aliasTok.length));
}

/**
 * Index (in tokens) of the first match of any alias in the text, or -1.
 * Exported for ranking by position.
 */
export function findAlias(textTokens: string[], aliases: string[]): number {
  let best = -1;
  for (const alias of aliases) {
    const a = tokenize(alias);
    if (a.length === 0) continue;
    // Single very short alias tokens (e.g. "ab") produce too many false hits.
    if (a.length === 1 && a[0].length < 2) continue;
    for (let i = 0; i + a.length <= textTokens.length; i++) {
      if (best !== -1 && i >= best) break;
      let ok = true;
      for (let j = 0; j < a.length; j++) {
        if (!tokenMatches(textTokens[i + j], a[j], j === a.length - 1)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        best = i;
        break;
      }
    }
  }
  return best;
}

export function matchesAny(text: string, aliases: string[]): boolean {
  return findAlias(tokenize(text), aliases) !== -1;
}

// ── Domains ─────────────────────────────────────────────────────────────────

/** Host without "www.", lowercase, or null for unparseable input. Accepts bare domains. */
export function hostOf(input: string | null | undefined): string | null {
  if (!input) return null;
  const s = input.trim();
  if (!s) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    return host.includes('.') ? host : null;
  } catch {
    return null;
  }
}

/** Same site: equal hosts, or one is a subdomain of the other. */
export function sameSite(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

const DOMAIN_IN_TEXT = /\b(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?=[\/\s)\]"'.,;:!?]|$)/gi;

export function domainsInText(text: string): string[] {
  const out = new Set<string>();
  for (const m of Array.from(text.matchAll(DOMAIN_IN_TEXT))) {
    const h = hostOf(m[1]);
    if (h) out.add(h);
  }
  return Array.from(out);
}

// ── Detection ───────────────────────────────────────────────────────────────

export interface EntitySpec {
  name: string;
  aliases?: string[];
  domain?: string | null;
}

function entityAliases(e: EntitySpec): string[] {
  return [e.name, ...(e.aliases ?? [])].filter((x) => typeof x === 'string' && x.trim().length > 0);
}

function entityInBusiness(e: EntitySpec, b: ExtractedBusiness): boolean {
  if (findAlias(tokenize(b.name ?? ''), entityAliases(e)) !== -1) return true;
  const eh = hostOf(e.domain ?? null);
  return !!eh && sameSite(eh, hostOf(b.url ?? null));
}

function entityInText(e: EntitySpec, textTokens: string[], textDomains: string[]): boolean {
  if (findAlias(textTokens, entityAliases(e)) !== -1) return true;
  const eh = hostOf(e.domain ?? null);
  return !!eh && textDomains.some((d) => sameSite(eh, d));
}

/**
 * Decide whether the brand / competitors are mentioned and at which rank.
 * Rank comes from the ordered extracted business list (1-based); when the
 * entity is only found in free text, it is "mentioned" with rank null.
 * Cited URLs alone do not count as a mention (a citation is not a recommendation).
 */
export function detectMentions(input: {
  answerText: string;
  extracted?: ExtractedBusiness[] | null;
  brand: EntitySpec;
  competitors?: EntitySpec[];
}): DetectionResult {
  const textTokens = tokenize(input.answerText ?? '');
  const textDomains = domainsInText(input.answerText ?? '');
  const list = (input.extracted ?? []).filter((b) => b && typeof b.name === 'string');

  const locate = (e: EntitySpec): { mentioned: boolean; rank: number | null } => {
    const idx = list.findIndex((b) => entityInBusiness(e, b));
    if (idx !== -1) return { mentioned: true, rank: idx + 1 };
    return { mentioned: entityInText(e, textTokens, textDomains), rank: null };
  };

  const brand = locate(input.brand);
  const competitorHits: CompetitorHit[] = [];
  for (const c of input.competitors ?? []) {
    if (!c?.name?.trim()) continue;
    const r = locate(c);
    if (r.mentioned) competitorHits.push({ name: c.name.trim(), rank: r.rank });
  }

  return { brandMentioned: brand.mentioned, brandRank: brand.rank, competitorHits };
}
