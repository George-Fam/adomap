'use strict';
// Applied before first paint: local copy of the theme chosen in settings (the source stays settings.json).
try {
  const t = localStorage.getItem('adomap.theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch {
  /* storage unavailable: the system theme applies */
}
