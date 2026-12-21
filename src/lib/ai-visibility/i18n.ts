import en from '@/messages/en.json';
import ru from '@/messages/ru.json';
import uz from '@/messages/uz.json';
import type { Lang } from './types';

type TelegramKey = keyof typeof en.AiVisibility.telegram;

const DICTS: Record<Lang, typeof en.AiVisibility.telegram> = {
  en: en.AiVisibility.telegram,
  ru: ru.AiVisibility.telegram,
  uz: uz.AiVisibility.telegram,
};

/** Server-side lookup for Telegram texts (strings live in src/messages/*.json). */
export function tg(lang: Lang | string | null | undefined, key: TelegramKey, vars: Record<string, string> = {}): string {
  const l: Lang = lang === 'ru' || lang === 'uz' ? lang : 'en';
  const template = DICTS[l][key] ?? DICTS.en[key];
  return template.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? '');
}
