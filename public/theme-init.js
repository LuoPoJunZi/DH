(() => {
  let stored = 'system';
  try {
    stored = localStorage.getItem('luopo-theme') || 'system';
  } catch {
    // Site data may be blocked; fall back to the system theme.
  }
  const dark =
    stored === 'dark' ||
    (stored === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
})();
