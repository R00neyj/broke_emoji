'use strict';

// Settings window (settings.html). Changes are saved to settings.json and
// broadcast; the gallery window applies their side effects (dock, autostart,
// gallery folder switch).

// Fills every control from `settings`; also run when the other window changed them.
function syncFields() {
  showBg(settings.bg);
  markPreset();
  for (const k of ['size', 'pad', 'tol']) $('set-' + k).value = settings[k];
  $('set-remove').value = settings.removeBg;
  $('set-fit').value = settings.fit;
  // Size and padding do not apply to "original".
  $('set-size').disabled = $('set-pad').disabled = settings.fit === 'original';
  $('set-sharpen').value = settings.sharpen;
  showSharpen();
  $('set-theme').value = settings.theme;
  $('set-dock-side').value = settings.dockSide;
  $('set-autostart').checked = settings.autostart;
  $('set-update-check').checked = settings.updateCheck;
  $('set-dir').value = settings.dir || 'gallery';
}

// Saves `key` and re-syncs (applyLook covers theme, fit and colors).
function set(key, value) {
  settings[key] = value;
  saveSettings();
  applyLook();
  syncFields();
}

// ---------- chat background ----------

// Shows a color in the fields without saving it (eyedropper live preview).
function showBg(hex) {
  $('set-bg').value = hex;
  $('set-bg-hex').value = hex.toUpperCase();
}

function applyBg(hex) {
  if (HEX.test(hex)) set('bg', hex.toLowerCase());
}

$('set-bg').oninput = (e) => applyBg(e.target.value);
$('set-bg-hex').onchange = (e) => {
  const v = e.target.value.trim();
  applyBg(v.startsWith('#') ? v : '#' + v);
  showBg(settings.bg);
};

// KakaoTalk's built-in chat background colors (채팅방 설정 → 배경화면 → 색상).
const KAKAO_BG_PRESETS = [
  '#bacee0', '#677bac', '#9dcdb8', '#51a5a0', '#9bb157',
  '#f8cd59', '#f99460', '#f68181', '#f7a2bd', '#5b4d49',
  '#d3d5d0', '#525252', '#404372', '#10374a', '#818b9c',
];
$('bg-presets').replaceChildren(...KAKAO_BG_PRESETS.map((hex) => {
  const b = el('button', 'preset');
  b.type = 'button';
  b.title = hex.toUpperCase();
  b.style.background = hex;
  b.dataset.hex = hex;
  b.onclick = () => applyBg(hex);
  return b;
}));
function markPreset() {
  document.querySelectorAll('.preset').forEach((b) => b.classList.toggle('on', b.dataset.hex === settings.bg));
}

let picking = false;
$('btn-eyedropper').onclick = () => {
  if (picking) return;
  picking = true;
  const onMove = new window.__TAURI__.core.Channel();
  onMove.onmessage = showBg;
  toast('색을 찍을 곳(카톡 채팅방 배경)을 클릭하세요 · Esc 취소', false, 60000);
  run(async () => {
    try {
      const hex = await invoke('pick_screen_color', { onMove });
      if (hex) {
        applyBg(hex);
        toast(`배경색을 ${hex.toUpperCase()}로 바꿨어요`);
      } else {
        showBg(settings.bg);
        toast('스포이드를 취소했어요');
      }
    } finally {
      picking = false;
    }
  });
};

// ---------- output ----------

for (const key of ['size', 'pad', 'tol']) {
  const input = $('set-' + key);
  input.onchange = () => {
    const [lo, hi] = RANGES[key];
    const v = Math.round(Number(input.value));
    set(key, Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : settings[key]);
  };
}
$('set-fit').onchange = (e) => set('fit', e.target.value);
$('set-remove').onchange = (e) => set('removeBg', e.target.value);
// Unsharp-mask amount (%) for shrunk copies; the label follows while dragging.
const showSharpen = () => { $('sharpen-value').textContent = settings.sharpen + '%'; };
$('set-sharpen').oninput = (e) => { settings.sharpen = Number(e.target.value); showSharpen(); };
$('set-sharpen').onchange = saveSettings;

// ---------- window / app ----------

$('set-theme').onchange = (e) => set('theme', e.target.value);
$('set-dock-side').onchange = (e) => set('dockSide', e.target.value);
$('set-autostart').onchange = (e) => set('autostart', e.target.checked);
$('set-update-check').onchange = (e) => set('updateCheck', e.target.checked);

$('btn-dir-apply').onclick = () => run(async () => {
  // The gallery window reloads on the settings-changed event.
  set('dir', await invoke('open_gallery', { dir: $('set-dir').value }));
  toast('갤러리 폴더를 바꿨어요');
});
$('btn-dir-open').onclick = () => run(() => invoke('reveal_gallery'));

// ---------- update check ----------

let latestTag = '';
$('btn-update').onclick = () => run(async () => {
  const btn = $('btn-update');
  const status = $('update-status');
  btn.disabled = true;
  if (latestTag) {
    // Confirmed: download, install and restart. On success the app exits and the new version starts.
    status.textContent = '설치 중… 곧 다시 시작돼요';
    try {
      await invoke('install_update', { tag: latestTag });
    } catch (e) {
      btn.disabled = false;
      status.textContent = '';
      throw e;
    }
    return;
  }
  status.textContent = '확인 중…';
  try {
    latestTag = await checkUpdate();
  } catch (e) {
    status.textContent = '';
    throw e;
  } finally {
    btn.disabled = false;
  }
  status.textContent = latestTag ? `새 버전 ${latestTag}` : '최신 버전이에요';
  if (latestTag) btn.textContent = '지금 업데이트';
});

// This window has no native drop handler, so a dropped file would otherwise
// replace the page; images are only added in the gallery window.
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => e.preventDefault());

// ---------- start ----------

onSettingsChanged(syncFields);
applyLook();
syncFields();
