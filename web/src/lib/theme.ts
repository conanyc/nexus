/** Theme application: localStorage takes effect immediately on first paint, server settings provide persistence */
export type Theme = 'light' | 'dark' | 'system';

const KEY = 'anm.theme';
const TRANSITION_CLASS = 'theme-transition';
const TRANSITION_MS = 240;
let transitionTimer: ReturnType<typeof setTimeout> | undefined;

/** Write the theme to <html data-theme>, triggering CSS variable switching */
export function applyTheme(theme: Theme): void {
  const el = document.documentElement;
  const t = theme === 'light' || theme === 'dark' || theme === 'system' ? theme : 'system';

  // No previous theme to compare on first paint, so no animation; on switch, first add the common transition class and force a style refresh,
  // then change the variables so all elements start changing color from the same moment.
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
    /* localStorage unavailable in private mode; ignore */
  }
}

/** Synchronously read the cached theme on first paint (avoid a white flash); follow the system when no cache */
export function applyCachedTheme(): void {
  let cached: string | null = null;
  try {
    cached = localStorage.getItem(KEY);
  } catch {
    /* Ignore */
  }
  if (cached === 'light' || cached === 'dark' || cached === 'system') applyTheme(cached);
  else document.documentElement.dataset.theme = 'system';
}
