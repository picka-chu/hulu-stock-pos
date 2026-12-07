/* HuluStock display preferences — saved locally on this device. */
(function () {
  'use strict';
  const KEY = 'hulustock.displayPreferences.v1';
  const defaults = { fontSize: 100, density: 'comfortable', fontFamily: 'inter', reducedMotion: false, highContrast: false };
  const clamp = (n, min, max) => Math.min(max, Math.max(min, Number(n) || min));
  function read() {
    try { return { ...defaults, ...(JSON.parse(localStorage.getItem(KEY) || '{}')) }; }
    catch (_) { return { ...defaults }; }
  }
  function apply(prefs) {
    const root = document.documentElement;
    root.style.setProperty('--user-font-scale', (clamp(prefs.fontSize, 85, 125) / 100).toString());
    root.style.setProperty('--user-font-family', prefs.fontFamily === 'system'
      ? 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
      : '"Inter", "Geist", system-ui, sans-serif');
    root.dataset.displayDensity = prefs.density === 'compact' ? 'compact' : 'comfortable';
    root.classList.toggle('user-reduced-motion', !!prefs.reducedMotion);
    root.classList.toggle('user-high-contrast', !!prefs.highContrast);
  }
  function save(prefs) {
    try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch (_) {}
    apply(prefs);
    renderPreview(prefs);
  }
  function renderPreview(prefs) {
    const value = document.getElementById('displayFontValue');
    const sample = document.getElementById('displayPreview');
    if (value) value.textContent = clamp(prefs.fontSize, 85, 125) + '%';
    if (sample) {
      sample.style.fontFamily = prefs.fontFamily === 'system' ? 'system-ui, sans-serif' : '"Inter", "Geist", sans-serif';
      sample.style.fontSize = (14 * clamp(prefs.fontSize, 85, 125) / 100) + 'px';
      sample.dataset.density = prefs.density;
      sample.querySelector('.display-preview-row').style.padding = prefs.density === 'compact' ? '7px 10px' : '12px 10px';
    }
    const status = document.getElementById('displaySavedStatus');
    if (status) status.textContent = 'Changes are applied automatically and saved on this device.';
  }
  function init() {
    const panel = document.getElementById('displaySettingsCard');
    if (!panel || panel.dataset.ready === 'true') return;
    panel.dataset.ready = 'true';
    let prefs = read();
    apply(prefs);
    const font = panel.querySelector('#displayFontSize');
    const density = panel.querySelector('#displayDensity');
    const family = panel.querySelector('#displayFontFamily');
    const motion = panel.querySelector('#displayReducedMotion');
    const contrast = panel.querySelector('#displayHighContrast');
    const update = () => {
      prefs = { fontSize: clamp(font.value, 85, 125), density: density.value, fontFamily: family.value,
        reducedMotion: motion.checked, highContrast: contrast.checked };
      save(prefs);
    };
    [font, density, family, motion, contrast].forEach(el => el.addEventListener('input', update));
    [density, family].forEach(el => el.addEventListener('change', update));
    font.value = prefs.fontSize;
    density.value = prefs.density;
    family.value = prefs.fontFamily;
    motion.checked = prefs.reducedMotion;
    contrast.checked = prefs.highContrast;
    panel.querySelector('#displayReset').addEventListener('click', () => {
      prefs = { ...defaults };
      font.value = prefs.fontSize; density.value = prefs.density; family.value = prefs.fontFamily;
      motion.checked = false; contrast.checked = false;
      save(prefs);
    });
    renderPreview(prefs);
  }
  const css = document.createElement('style');
  css.textContent = `
    html { font-size: calc(16px * var(--user-font-scale, 1)); }
    body { font-family: var(--user-font-family, "Inter", "Geist", system-ui, sans-serif); font-size: calc(14px * var(--user-font-scale, 1)); }
    html[data-display-density="compact"] .data-table th,
    html[data-display-density="compact"] .data-table td { padding-top: .48rem; padding-bottom: .48rem; }
    html[data-display-density="compact"] .card-header { min-height: 50px; padding-top: .75rem; padding-bottom: .75rem; }
    html[data-display-density="compact"] .card-body { padding-top: .9rem; padding-bottom: .9rem; }
    html[data-display-density="compact"] .stat-card { min-height: 94px; padding: .85rem 1rem; }
    html.user-reduced-motion *, html.user-reduced-motion *::before, html.user-reduced-motion *::after {
      animation-duration: .01ms !important; animation-iteration-count: 1 !important;
      transition-duration: .01ms !important; scroll-behavior: auto !important;
    }
    html.user-high-contrast { --text-2: #354258; --text-3: #59677D; --border: #C4CEDD; --border-color: #C4CEDD; }
    html.dark.user-high-contrast { --text-2: #D5DEEC; --text-3: #B0BED2; --border: #52627B; --border-color: #52627B; }
    #displaySettingsCard .display-setting-row { display:flex;align-items:center;justify-content:space-between;gap:18px;padding:15px 0;border-bottom:1px solid var(--border); }
    #displaySettingsCard .display-setting-row:last-child { border-bottom:0; }
    #displaySettingsCard .display-setting-copy { min-width:0; }
    #displaySettingsCard .display-setting-title { display:block;color:var(--text-1);font-size:13px;font-weight:650; }
    #displaySettingsCard .display-setting-help { display:block;color:var(--text-3);font-size:11px;line-height:1.5;margin-top:3px; }
    #displaySettingsCard .display-control { width:min(240px,48%);flex:none; }
    #displaySettingsCard input[type=range] { width:100%;accent-color:var(--primary); }
    #displaySettingsCard .display-switch { width:42px;height:24px;accent-color:var(--primary);flex:none; }
    #displayPreview { border:1px solid var(--border);border-radius:10px;background:var(--bg);padding:12px;margin-top:14px; }
    #displayPreview .display-preview-row { border:1px solid var(--border);background:var(--surface);border-radius:7px;margin-top:8px;color:var(--text-1); }
    @media(max-width:640px){#displaySettingsCard .display-setting-row{align-items:flex-start;flex-direction:column;gap:9px}#displaySettingsCard .display-control{width:100%}}
  `;
  document.head.appendChild(css);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  // The settings page can be mounted after initial boot; retry on navigation.
  new MutationObserver(() => { if (document.getElementById('displaySettingsCard') && !document.getElementById('displaySettingsCard').dataset.ready) init(); })
    .observe(document.body, { childList: true, subtree: true });
  window.HuluStockDisplaySettings = { reset: () => { try { localStorage.removeItem(KEY); } catch (_) {} apply(defaults); } };
})();