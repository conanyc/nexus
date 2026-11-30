/**
 * 界面语言字典。语言偏好存服务端设置，运行时通过 <html lang> 与 localStorage 同步。
 * t() 用于有稳定 key 的导航/标题；tr() 按中文原文查表，覆盖页面正文、按钮与弹窗；
 * trt 是模板字面量版本，只翻译静态片段，保留插值。
 */
import { useSyncExternalStore } from 'react';
import { ZH_TO_EN } from './i18n-dict.ts';

export type Lang = 'zh' | 'en';

const DICT: Record<string, { zh: string; en: string }> = {
  // 导航
  'nav.overview': { zh: '概览', en: 'Overview' },
  'nav.nodes': { zh: '节点', en: 'Nodes' },
  'nav.providers': { zh: '提供商', en: 'Providers' },
  'nav.gateway': { zh: '网关', en: 'Gateway' },
  'nav.usage': { zh: '用量', en: 'Usage' },
  'nav.settings': { zh: '设置', en: 'Settings' },
  'brand.tagline': { zh: 'AI CLI 节点中枢', en: 'AI CLI Node Hub' },
  // 通用操作与状态
  'common.save': { zh: '保存修改', en: 'Save changes' },
  'common.saved': { zh: '已保存', en: 'Saved' },
  'common.saving': { zh: '保存中…', en: 'Saving…' },
  'common.cancel': { zh: '取消', en: 'Cancel' },
  'common.confirm': { zh: '确认', en: 'Confirm' },
  'common.running': { zh: '运行中', en: 'Running' },
  'common.stopped': { zh: '未启动', en: 'Stopped' },
  'common.loading': { zh: '加载中…', en: 'Loading…' },
  'common.retry': { zh: '重试', en: 'Retry' },
  // 页面标题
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
    /* 忽略 */
  }
  document.documentElement.lang = current === 'en' ? 'en' : 'zh-CN';
  listeners.forEach((fn) => fn());
}

export function initLang(): void {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem('anm.lang');
  } catch {
    /* 忽略 */
  }
  setLang(saved === 'en' ? 'en' : 'zh');
}

export function t(key: string): string {
  const row = DICT[key];
  return row ? row[current] : key;
}

/** 订阅语言变化，返回取消订阅函数（配合 useSyncExternalStore 或手动 forceUpdate） */
export function subscribeLang(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** React 订阅：语言变化触发组件重渲染 */
export function useLang(): Lang {
  return useSyncExternalStore(subscribeLang, currentLang, currentLang);
}

const ZH_KEYS = Object.keys(ZH_TO_EN); // 词典已按 key 长度降序排列
const trCache = new Map<string, string>();

/** 把中文文案译成当前语言；中文模式原样返回。先整句命中，再按短语兜底。 */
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

/** 带插值的文案：只翻译静态片段，数值/变量原样保留 */
export function trt(strings: TemplateStringsArray, ...values: unknown[]): string {
  let out = '';
  for (let i = 0; i < strings.length; i++) {
    out += tr(strings[i]);
    if (i < values.length) out += String(values[i]);
  }
  return out;
}
