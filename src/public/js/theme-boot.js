// Apply persisted theme, locale & font before first paint (no FOUC). Loaded with a plain, blocking
// <script src> in <head> (the Content-Security-Policy forbids inline scripts).
(function () {
  // Light by default. Dark only for a choice made after the theme migration (ui.theme_v 2),
  // so an old stored 'dark' does not flash before config.js migrates it.
  var theme = 'light';
  try {
    var storedUi = (JSON.parse(localStorage.getItem('rig-config') || '{}') || {}).ui || {};
    if (localStorage.getItem('rig-theme') === 'dark' && storedUi.theme_v === 2) theme = 'dark';
  } catch (e) {}
  var root = document.documentElement;
  root.classList.remove('dark', 'light');
  root.classList.add(theme);
  try {
    var locale = localStorage.getItem('rig-locale');
    if (locale === 'tr' || locale === 'en') root.lang = locale;
  } catch (e) {}
  try {
    var ui = (JSON.parse(localStorage.getItem('rig-config') || '{}') || {}).ui || {};
    if (ui.locale === 'tr' || ui.locale === 'en') root.lang = ui.locale;
    if (ui.font_family) root.dataset.font = ui.font_family;
    if (ui.font_size) root.style.setProperty('--rig-font-scale', String(ui.font_size / 14));
  } catch (e) {}
})();
