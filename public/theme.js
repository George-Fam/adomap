'use strict';
// Applied before first paint: local copy of the theme chosen in settings. The shell's applyTheme
// writes it in both hosts (desktop: from settings.json; web extension: from 'adomap.ext.theme').
try {
  const t = localStorage.getItem('adomap.theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch {
  /* storage unavailable: the system theme applies */
}
