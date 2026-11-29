// Light is the default. The choice is kept in this browser and nowhere else.
(() => {
  const read = () => { try { return localStorage.getItem('cortex.theme'); } catch { return null; } };
  const apply = (theme) => { document.documentElement.dataset.theme = theme; const b = document.getElementById('theme'); if (b) b.textContent = theme === 'dark' ? 'Light' : 'Dark'; };
  apply(read() === 'dark' ? 'dark' : 'light');
  addEventListener('DOMContentLoaded', () => {
    apply(document.documentElement.dataset.theme);
    document.getElementById('theme')?.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem('cortex.theme', next); } catch { /* private mode */ }
      apply(next);
      // The replay on this page is the same site, so it follows the same choice.
      const replay = document.querySelector('iframe')?.contentDocument;
      if (replay) replay.documentElement.dataset.theme = next;
    });
  });
})();
