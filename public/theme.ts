// Theme choice: system (default), light or dark. Loaded as a classic script in <head>, before the
// stylesheet applies, so a forced theme doesn't flash. "system" follows prefers-color-scheme and falls
// back to dark when the browser states no preference. app.ts calls window.itsyTheme from the menu.
type ThemeChoice = 'system' | 'light' | 'dark';
interface Window { itsyTheme: { get(): ThemeChoice; set(choice: ThemeChoice): void } }

(() => {
  const KEY = 'th.theme'; // same prefix and JSON encoding as app.ts's store
  const root = document.documentElement;
  // <meta name="theme-color">: the first is the dark colour, the second (media=light) the light one.
  const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
  const original = metas.map((m) => m.content);

  const get = (): ThemeChoice => {
    try {
      const v: unknown = JSON.parse(localStorage.getItem(KEY) || '"system"');
      return v === 'light' || v === 'dark' ? v : 'system';
    } catch { return 'system'; }
  };
  const apply = (choice: ThemeChoice) => {
    if (choice === 'system') delete root.dataset.theme; else root.dataset.theme = choice;
    metas.forEach((m, i) => { m.content = choice === 'system' ? original[i] : original[choice === 'dark' ? 0 : metas.length - 1]; });
  };

  window.itsyTheme = {
    get,
    set(choice) {
      try { localStorage.setItem(KEY, JSON.stringify(choice)); } catch { /* private mode: still applies for this page */ }
      apply(choice);
    },
  };
  apply(get());
})();
