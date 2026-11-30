/**
 * UI language dictionary. Language preference is stored in server settings and synced at runtime via <html lang> and localStorage.
 * t() is for navigation/titles with stable keys; tr() looks up by original Chinese text, covering page body, buttons and dialogs;
 * trt is the template-literal version: only static fragments are translated, interpolations are preserved.
 */
import { useSyncExternalStore } from 'react';
import { ZH_TO_EN } from './i18n-dict.ts';

export type Lang = 'zh' | 'en';

const DICT: Record<string, { zh: string; en: string }> = {
  // Navigation
  'nav.overview': { zh: '概览', en: 'Overview' },
  'nav.nodes': { zh: '节点', en: 'Nodes' },
  'nav.providers': { zh: '提供商', en: 'Providers' },
  'nav.gateway': { zh: '网关', en: 'Gateway' },
  'nav.usage': { zh: '用量', en: 'Usage' },
  'nav.settings': { zh: '设置', en: 'Settings' },
  'brand.tagline': { zh: 'AI CLI 节点中枢', en: 'AI CLI Node Hub' },
  // Common actions and statuses
  'common.save': { zh: '保存修改', en: 'Save changes' },
  'common.saved': { zh: '已保存', en: 'Saved' },
  'common.saving': { zh: '保存中…', en: 'Saving…' },
  'common.cancel': { zh: '取消', en: 'Cancel' },
  'common.confirm': { zh: '确认', en: 'Confirm' },
  'common.running': { zh: '运行中', en: 'Running' },
  'common.stopped': { zh: '未启动', en: 'Stopped' },
  'common.loading': { zh: '加载中…', en: 'Loading…' },
  'common.retry': { zh: '重试', en: 'Retry' },
  // Page titles
  'page.overview': { zh: '概览', en: 'Overview' },
  'page.nodes': { zh: '节点', en: 'Nodes' },
  'page.providers': { zh: '提供商与模型', en: 'Providers & Models' },
  'page.gateway': { zh: '网关', en: 'Gateway' },
  'page.usage': { zh: '用量与成本', en: 'Usage & Cost' },
  'page.settings': { zh: '设置', en: 'Settings' },
};

let current: Lang = 'zh';
const listeners = new Set<() => void>();

export function currentLang(): Lang {
  return current;
}

export function setLang(lang: Lang): void {
  current = lang === 'en' ? 'en' : 'zh';
  try {
    localStorage.setItem('anm.lang', current);
  } catch {
    /* ignore */
  }
  document.documentElement.lang = current === 'en' ? 'en' : 'zh-CN';
  listeners.forEach((fn) => fn());
}

export function initLang(): void {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem('anm.lang');
  } catch {
    /* ignore */
  }
  setLang(saved === 'en' ? 'en' : 'zh');
}

export function t(key: string): string {
  const row = DICT[key];
  return row ? row[current] : key;
}

/** Subscribe to language changes; returns an unsubscribe function (for useSyncExternalStore or manual forceUpdate) */
export function subscribeLang(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** React subscription: language changes trigger component re-renders */
export function useLang(): Lang {
  return useSyncExternalStore(subscribeLang, currentLang, currentLang);
}

const ZH_KEYS = Object.keys(ZH_TO_EN); // The dictionary is already sorted by key length descending
const trCache = new Map<string, string>();

/** Translate Chinese text into the current language; in Chinese mode return it unchanged. Match whole sentences first, then fall back to phrases. */
export function tr(text: string): string {
  if (current !== 'en' || !text) return text;
  const cached = trCache.get(text);
  if (cached !== undefined) return cached;

  const trimmed = text.trim();
  let out = ZH_TO_EN[trimmed];
  if (out === undefined) {
    out = text;
    for (const key of ZH_KEYS) {
      if (out.includes(key)) out = out.split(key).join(ZH_TO_EN[key]);
    }
  } else if (trimmed !== text) {
    const at = text.indexOf(trimmed);
    out = text.slice(0, at) + out + text.slice(at + trimmed.length);
  }
  trCache.set(text, out);
  return out;
}

/** Text with interpolations: only static fragments are translated; numbers/variables are preserved as-is */
export function trt(strings: TemplateStringsArray, ...values: unknown[]): string {
  let out = '';
  for (let i = 0; i < strings.length; i++) {
    out += tr(strings[i]);
    if (i < values.length) out += String(values[i]);
  }
  return out;
}
