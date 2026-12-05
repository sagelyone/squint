// @ts-check
// A classic script loaded before the body, so what it sets applies before first paint. The page
// follows the system theme until the toggle picks the other one; picking the system's again
// returns to following it. It also hides the page while saved work is restored, until main.js
// has it back, so the page doesn't show empty first.

(() => {
  const KEY = 'squint-theme';
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  /** @type {string | null} */
  let chosen = null;
  try {
    chosen = localStorage.getItem(KEY);
  } catch {}

  const apply = () => {
    root.dataset.theme = chosen === 'light' || chosen === 'dark' ? chosen : system.matches ? 'dark' : 'light';
    document.getElementById('theme')?.setAttribute('aria-pressed', String(root.dataset.theme === 'dark'));
  };
  apply();
  system.addEventListener('change', apply);
  try {
    if (localStorage.getItem('squint.saved')) root.dataset.restoring = '';
  } catch {}

  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.getElementById('theme')?.addEventListener('click', () => {
      const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
      chosen = (next === 'dark') === system.matches ? null : next;
      try {
        if (chosen) localStorage.setItem(KEY, chosen);
        else localStorage.removeItem(KEY);
      } catch {}
      apply();
    });
  });
})();
