'use strict';

// Shared by the gallery window (main.js) and the settings window (settings.js):
// settings, small DOM helpers, toast and the look (theme, chat background).

const { invoke } = window.__TAURI__.core;
const { emit, listen } = window.__TAURI__.event;
const appWindow = window.__TAURI__.window.getCurrentWindow();

// Settings format version. Bump it (with a step in normalizeSettings) when a
// release has to reset a saved value once; the user's later choice then sticks.
const SCHEMA = 1;
const DEFAULTS = { bg: '#bacee0', size: 120, pad: 0, fit: 'contain', sharpen: 35, removeBg: 'ask', tol: 24, dock: false, dockSide: 'right', autostart: false, updateCheck: false, dir: '', theme: 'system', packRows: 2, editorW: 720, editorH: 720, brush: 20, schema: SCHEMA };
const ENUMS = { fit: ['contain', 'cover', 'original'], theme: ['system', 'light', 'dark'], dockSide: ['right', 'left'], removeBg: ['ask', 'always', 'never'] };
// Inclusive ranges; the settings inputs clamp to the same bounds.
const RANGES = { size: [32, 1024], pad: [0, 40], sharpen: [0, 100], tol: [0, 128], packRows: [1, 3], editorW: [400, 4000], editorH: [360, 4000], brush: [1, 150] };
const HEX = /^#[0-9a-f]{6}$/i;

// Keeps only known keys with valid values; anything else falls back to the default,
// so old keys and hand-edited mistakes in settings.json do not linger.
function normalizeSettings(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  const s = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    const x = v[key];
    if (ENUMS[key]) {
      if (ENUMS[key].includes(x)) s[key] = x;
    } else if (RANGES[key]) {
      const [lo, hi] = RANGES[key];
      if (Number.isFinite(x) && x >= lo && x <= hi) s[key] = Math.round(x);
    } else if (key === 'bg') {
      if (HEX.test(x)) s.bg = x.toLowerCase();
    } else if (typeof x === typeof DEFAULTS[key]) {
      s[key] = x;
    }
  }
  // Schema 1: everyone starts again from asking before background removal
  // (this also replaces the old checkbox values true/false).
  if (!(v.schema >= 1)) s.removeBg = 'ask';
  s.schema = SCHEMA;
  return s;
}

function parseSettings(text) {
  try {
    return JSON.parse(text || '{}');
  } catch {
    return {};
  }
}

// settings.json next to the exe, injected by the backend before this script runs.
const savedSettings = parseSettings(window.__SETTINGS__);
const settings = normalizeSettings(savedSettings);
// The gallery saves once after a schema step, so the reset is not applied again.
const settingsMigrated = !(savedSettings?.schema >= SCHEMA);

// Persists and tells the other window (gallery ⇄ settings) to re-sync.
const saveSettings = () => invoke('save_settings', { json: JSON.stringify(settings, null, 2) })
  .then(() => emit('settings-changed', settings))
  .catch(showError);

// Calls `fn(prev)` after a settings-changed event was applied; `prev` holds the
// values from before, so a window can react only to what changed.
function onSettingsChanged(fn) {
  listen('settings-changed', ({ payload }) => {
    const prev = { ...settings };
    Object.assign(settings, normalizeSettings(payload));
    applyLook();
    fn(prev);
  });
}

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

let toastTimer;
function toast(msg, isError, ms) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('error', !!isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms ?? (isError ? 3500 : 1600));
}

const showError = (e) => toast(String(e), true);

async function run(fn) {
  try {
    await fn();
  } catch (e) {
    showError(e);
  }
}

// Theme plus the CSS variables that make previews look like the copied image.
// Gallery preview mirrors what gets copied; "original" previews like contain.
const systemDark = matchMedia('(prefers-color-scheme: dark)');
function applyLook() {
  const root = document.documentElement;
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && systemDark.matches);
  root.dataset.theme = dark ? 'dark' : 'light';
  root.style.setProperty('--chat-bg', settings.bg);
  root.style.setProperty('--pad', settings.pad + '%');
  root.style.setProperty('--fit', settings.fit === 'original' ? 'contain' : settings.fit);
  root.style.setProperty('--pack-rows', settings.packRows); // gallery tab bar height
  // Native title bar follows too (null = follow the OS).
  appWindow.setTheme(settings.theme === 'system' ? null : settings.theme).catch(() => {});
}
systemDark.addEventListener('change', applyLook);
addEventListener('contextmenu', (e) => e.preventDefault());

// Network calls: asks GitHub for the latest release (settings button, or at
// start when enabled); the download runs only after the user confirms.
const LATEST_RELEASE_API = 'https://api.github.com/repos/R00neyj/broke_emoji/releases/latest';
const versionParts = (v) => String(v).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
function isNewer(a, b) {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}
// Returns the newer release tag, or '' when up to date.
async function checkUpdate() {
  const res = await fetch(LATEST_RELEASE_API, { headers: { Accept: 'application/vnd.github+json' } });
  if (!res.ok) throw new Error(`업데이트 정보를 가져오지 못했어요 (${res.status})`);
  const tag = (await res.json()).tag_name;
  return isNewer(tag, await window.__TAURI__.app.getVersion()) ? tag : '';
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------- canvas ----------
// (tests/original-size.browser.py loads this section from here to the end of the file.)

const canvasOf = (w, h) => {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
};
const pngBlob = (c) => new Promise((res) => c.toBlob(res, 'image/png'));
const pngBytes = async (c) => new Uint8Array(await (await pngBlob(c)).arrayBuffer());

// Raw request body with names in headers: no per-byte JSON serialization.
const savePng = (tab, png) => invoke('save_image', png, { headers: { tab: encodeURIComponent(tab) } });
const replacePng = (tab, name, png) =>
  invoke('replace_image', png, { headers: { tab: encodeURIComponent(tab), name: encodeURIComponent(name) } });
