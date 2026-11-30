/** 主题应用：localStorage 供首屏即时生效，服务端设置做持久化 */
export type Theme = 'light' | 'dark' | 'system';

const KEY = 'anm.theme';
const TRANSITION_CLASS = 'theme-transition';
const TRANSITION_MS = 240;
let transitionTimer: ReturnType<typeof setTimeout> | undefined;

/** 把主题写到 <html data-theme>，触发 CSS 变量切换 */
export function applyTheme(theme: Theme): void {
  const el = document.documentElement;
  const t = theme === 'light' || theme === 'dark' || theme === 'system' ? theme : 'system';

  // 首屏没有旧主题可比，不做动画；切换时先挂统一过渡类并强制刷新样式，
  // 再改变量，保证所有元素从同一个时间点开始变色。
  if (el.dataset.theme && el.dataset.theme !== t) {
    el.classList.add(TRANSITION_CLASS);
    void el.offsetWidth;
    if (transitionTimer) clearTimeout(transitionTimer);
    transitionTimer = setTimeout(() => el.classList.remove(TRANSITION_CLASS), TRANSITION_MS);
  }
  el.dataset.theme = t;
  try {
    localStorage.setItem(KEY, t);
  } catch {
    /* 隐私模式下 localStorage 不可用，忽略 */
  }
}

/** 首屏同步读取本地缓存的主题（避免闪白）；没有缓存则跟随系统 */
export function applyCachedTheme(): void {
  let cached: string | null = null;
  try {
    cached = localStorage.getItem(KEY);
  } catch {
    /* 忽略 */
  }
  if (cached === 'light' || cached === 'dark' || cached === 'system') applyTheme(cached);
  else document.documentElement.dataset.theme = 'system';
}
