'use strict';

// Editor window (editor.html): crops or erases one gallery image. A window of its
// own, so a small docked gallery need not be resized for editing; its size is
// remembered in settings (editorW/editorH). Saves reach the gallery through the
// `image-saved` event, and the gallery retargets an open editor via `editor-open`.

const { eraseAt } = window.imaging;

const target = { mode: '', tab: '', name: '' };
let dirty = false; // unsaved changes, confirmed before they are dropped
let imageUrl = ''; // object URL of the loaded image (the crop view shows it in an <img>)

async function loadImage(tab, name) {
  const bytes = await invoke('read_image', { tab, name });
  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
  const img = new Image();
  img.src = imageUrl;
  await img.decode();
  return img;
}

const discardOk = () => !dirty || confirm('저장하지 않은 편집이 있어요. 버릴까요?');

async function open(t) {
  if (!discardOk()) return;
  const img = await loadImage(t.tab, t.name);
  Object.assign(target, t);
  dirty = false;
  $('cropper').hidden = t.mode !== 'crop';
  $('eraser').hidden = t.mode !== 'erase';
  if (t.mode === 'crop') openCropper(img);
  else openEraser(img);
}

// Saves as a new image or over the original, tells the gallery, closes the window.
async function save(png, replace, message) {
  if (replace) await replacePng(target.tab, target.name, png);
  else await savePng(target.tab, png);
  await emit('image-saved', { tab: target.tab, name: target.name, replaced: replace, message });
  dirty = false;
  await appWindow.close();
}

// Window size and brush size are kept in settings; saved once the user pauses.
let saveTimer;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSettings, 500);
}

// ---------- crop ----------

// Crop rectangle in source-image pixels; the box on screen is derived from it.
// The box may extend past the image inside a square "frame" of the image's long
// side, so a wide/tall image can be squared without losing anything; the extra
// area stays transparent and is filled with the chat background on copy.
const crop = { img: null, x: 0, y: 0, w: 0, h: 0, scale: 1, ox: 0, oy: 0, frame: null };
const MIN_CROP = 8;
// Room around the frame so handles on its edge are not clipped by the stage.
const CROP_INSET = 12;

function openCropper(img) {
  const iw = img.naturalWidth, ih = img.naturalHeight, side = Math.max(iw, ih);
  const frame = { x: (iw - side) / 2, y: (ih - side) / 2, w: side, h: side };
  Object.assign(crop, { img, frame });
  $('crop-img').src = img.src;
  // Default: the largest centered square that stays inside the image.
  const inner = Math.min(iw, ih);
  Object.assign(crop, { x: (iw - inner) / 2, y: (ih - inner) / 2, w: inner, h: inner });
  if (!$('crop-square').checked) Object.assign(crop, { x: 0, y: 0, w: iw, h: ih });
  layoutCrop();
}

function layoutCrop() {
  const { img, frame } = crop;
  const stage = $('crop-stage').getBoundingClientRect();
  const scale = Math.max(1, Math.min(stage.width, stage.height) - 2 * CROP_INSET) / frame.w;
  // Screen origin of image pixel (0,0), with the frame centered in the stage.
  const ox = (stage.width - frame.w * scale) / 2 - frame.x * scale;
  const oy = (stage.height - frame.h * scale) / 2 - frame.y * scale;
  Object.assign(crop, { scale, ox, oy });
  Object.assign($('crop-img').style, {
    left: ox + 'px', top: oy + 'px',
    width: img.naturalWidth * scale + 'px', height: img.naturalHeight * scale + 'px',
  });
  drawCropBox();
}

function drawCropBox() {
  const s = crop.scale;
  Object.assign($('crop-box').style, {
    left: crop.ox + crop.x * s + 'px', top: crop.oy + crop.y * s + 'px',
    width: crop.w * s + 'px', height: crop.h * s + 'px',
  });
}

// Resizes by the dragged handle (`dir`: "n", "se", ...); the opposite edges stay put.
// With the square lock, an edge handle keeps the box centered on the other axis,
// shifting it as needed so it can still grow to the full frame.
function resizeCrop(start, dir, dx, dy) {
  const f = crop.frame, fr = f.x + f.w, fb = f.y + f.h;
  const W = dir.includes('w'), E = dir.includes('e'), N = dir.includes('n'), S = dir.includes('s');
  let l = start.x, t = start.y, r = start.x + start.w, b = start.y + start.h;
  if (W) l = clamp(l + dx, f.x, r - MIN_CROP);
  if (E) r = clamp(r + dx, l + MIN_CROP, fr);
  if (N) t = clamp(t + dy, f.y, b - MIN_CROP);
  if (S) b = clamp(b + dy, t + MIN_CROP, fb);
  if ($('crop-square').checked) {
    const horiz = W || E, vert = N || S;
    // Room from the fixed edges toward the dragged ones.
    const roomX = W ? r - f.x : E ? fr - l : f.w;
    const roomY = N ? b - f.y : S ? fb - t : f.h;
    const want = horiz && vert ? Math.max(r - l, b - t) : horiz ? r - l : b - t;
    const side = clamp(want, MIN_CROP, Math.min(roomX, roomY));
    if (W) l = r - side;
    else if (E) r = l + side;
    else { l = clamp((l + r - side) / 2, f.x, fr - side); r = l + side; }
    if (N) t = b - side;
    else if (S) b = t + side;
    else { t = clamp((t + b - side) / 2, f.y, fb - side); b = t + side; }
  }
  Object.assign(crop, { x: l, y: t, w: r - l, h: b - t });
}

$('crop-box').onpointerdown = (e) => {
  e.preventDefault();
  const box = $('crop-box');
  box.setPointerCapture(e.pointerId);
  const dir = e.target.closest('.crop-handle')?.dataset.dir;
  const start = { px: e.clientX, py: e.clientY, x: crop.x, y: crop.y, w: crop.w, h: crop.h };
  const f = crop.frame, right = f.x + f.w, bottom = f.y + f.h;
  box.onpointermove = (m) => {
    const dx = (m.clientX - start.px) / crop.scale, dy = (m.clientY - start.py) / crop.scale;
    if (dir) {
      resizeCrop(start, dir, dx, dy);
    } else {
      crop.x = clamp(start.x + dx, f.x, right - crop.w);
      crop.y = clamp(start.y + dy, f.y, bottom - crop.h);
    }
    dirty = true;
    drawCropBox();
  };
  box.onpointerup = () => { box.onpointermove = box.onpointerup = null; };
};

$('crop-square').onchange = (e) => {
  if (!e.target.checked) return;
  const side = Math.min(crop.w, crop.h);
  Object.assign(crop, { x: crop.x + (crop.w - side) / 2, y: crop.y + (crop.h - side) / 2, w: side, h: side });
  dirty = true;
  drawCropBox();
};

function croppedPng() {
  const x = Math.round(crop.x), y = Math.round(crop.y);
  const w = Math.max(1, Math.round(crop.w)), h = Math.max(1, Math.round(crop.h));
  const c = canvasOf(w, h);
  // Areas of the box outside the image stay transparent.
  c.getContext('2d').drawImage(crop.img, -x, -y);
  return pngBytes(c);
}

$('crop-cancel').onclick = () => appWindow.close();
$('crop-new').onclick = () => run(async () => save(await croppedPng(), false, '잘라서 새 이미지로 저장했어요'));
$('crop-overwrite').onclick = () => run(async () => save(await croppedPng(), true, '잘라서 덮어썼어요'));

// ---------- erase ----------

// 마법봉: the clicked connected area of similar color (as the automatic removal,
// e.g. the inside of a letter "ㅇ" it keeps). 지우개 / 복원: round hard-edged brush
// that clears pixels or paints the opened image's pixels back. Previewed on the
// chat background (CSS). Wheel zooms around the cursor; Space+drag or the middle
// button pans.
const ERASE_UNDO = 20; // each step holds a full RGBA copy of the image
const eraser = { data: null, orig: null, undo: [], tool: 'wand' };
const view = { scale: 1, fit: 1, x: 0, y: 0 }; // canvas placement in the stage (CSS px)
const HINTS = {
  wand: '클릭: 이어진 비슷한 색 지우기 · 휠: 확대 · 스페이스+드래그: 이동',
  erase: '드래그: 지우기 · [ ]: 크기 · 휠: 확대 · 스페이스+드래그: 이동',
  restore: '드래그: 원래대로 · [ ]: 크기 · 휠: 확대 · 스페이스+드래그: 이동',
};
let spaceHeld = false;
let gesture = null; // active pointer gesture: { pan } or { stroke }

function openEraser(img) {
  const c = $('erase-canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, c.width, c.height);
  Object.assign(eraser, { data, orig: new Uint8ClampedArray(data.data), undo: [] });
  $('erase-undo').disabled = true;
  fitView();
}

function fitView() {
  const c = $('erase-canvas');
  const stage = $('erase-stage').getBoundingClientRect();
  view.fit = Math.max(0.01, Math.min((stage.width - 24) / c.width, (stage.height - 24) / c.height));
  view.scale = view.fit;
  view.x = (stage.width - c.width * view.scale) / 2;
  view.y = (stage.height - c.height * view.scale) / 2;
  applyView();
}

function applyView() {
  Object.assign($('erase-canvas').style, {
    left: view.x + 'px', top: view.y + 'px',
    width: eraser.data.width * view.scale + 'px', height: eraser.data.height * view.scale + 'px',
  });
  $('zoom-fit').textContent = Math.round(view.scale * 100) + '%';
  sizeBrushCursor();
}

// Zooms to `scale`, keeping the image point under stage position (sx, sy) in place.
function zoomAt(sx, sy, scale) {
  const s = clamp(scale, Math.min(view.fit, 1) / 2, 32);
  view.x = sx - ((sx - view.x) * s) / view.scale;
  view.y = sy - ((sy - view.y) * s) / view.scale;
  view.scale = s;
  applyView();
}

function setTool(tool) {
  eraser.tool = tool;
  for (const b of document.querySelectorAll('[data-tool]')) b.classList.toggle('on', b.dataset.tool === tool);
  $('brush-row').hidden = tool === 'wand';
  $('erase-stage').classList.toggle('brush-mode', tool !== 'wand');
  $('erase-hint').textContent = HINTS[tool];
  if (tool === 'wand') $('brush-cursor').hidden = true;
}

function setBrush(size) {
  settings.brush = clamp(Math.round(size), 1, 150);
  $('brush-size').value = settings.brush;
  $('brush-value').textContent = settings.brush + 'px';
  sizeBrushCursor();
}

function sizeBrushCursor() {
  const d = Math.max(4, settings.brush * view.scale);
  Object.assign($('brush-cursor').style, { width: d + 'px', height: d + 'px' });
}

// Paints one round dab centered at image point (cx, cy); true if a pixel changed.
// The pixel under the point always counts, so a 1px brush is never empty.
function dab(cx, cy) {
  const { width: W, height: H, data: d } = eraser.data;
  const o = eraser.orig;
  const r = settings.brush / 2, r2 = r * r;
  const px = Math.floor(cx), py = Math.floor(cy);
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(W - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(H - 1, Math.ceil(cy + r));
  const restore = eraser.tool === 'restore';
  let changed = false;
  for (let y = y0; y <= y1; y++) {
    const dy = y + 0.5 - cy;
    for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - cx;
      if (dx * dx + dy * dy > r2 && (x !== px || y !== py)) continue;
      const i = (y * W + x) * 4;
      if (restore) {
        if (d[i] === o[i] && d[i + 1] === o[i + 1] && d[i + 2] === o[i + 2] && d[i + 3] === o[i + 3]) continue;
        d[i] = o[i]; d[i + 1] = o[i + 1]; d[i + 2] = o[i + 2]; d[i + 3] = o[i + 3];
      } else {
        if (d[i + 3] === 0) continue;
        d[i] = d[i + 1] = d[i + 2] = d[i + 3] = 0;
      }
      changed = true;
    }
  }
  return changed;
}

// Dabs from the stroke's last point to `p` (image px), close enough to leave no
// gaps, then repaints only the touched rectangle.
function strokeTo(p) {
  const s = gesture.stroke;
  const step = Math.max(0.5, settings.brush / 4);
  const n = Math.max(1, Math.ceil(Math.hypot(p.x - s.last.x, p.y - s.last.y) / step));
  for (let k = s.started ? 1 : 0; k <= n; k++) {
    if (dab(s.last.x + ((p.x - s.last.x) * k) / n, s.last.y + ((p.y - s.last.y) * k) / n)) s.changed = true;
  }
  const { width: W, height: H } = eraser.data;
  const r = settings.brush / 2 + 1;
  const x0 = clamp(Math.floor(Math.min(p.x, s.last.x) - r), 0, W), x1 = clamp(Math.ceil(Math.max(p.x, s.last.x) + r), 0, W);
  const y0 = clamp(Math.floor(Math.min(p.y, s.last.y) - r), 0, H), y1 = clamp(Math.ceil(Math.max(p.y, s.last.y) + r), 0, H);
  if (x1 > x0 && y1 > y0) $('erase-canvas').getContext('2d').putImageData(eraser.data, 0, 0, x0, y0, x1 - x0, y1 - y0);
  s.last = p;
  s.started = true;
}

function pushUndo(before) {
  if (eraser.undo.push(before) > ERASE_UNDO) eraser.undo.shift();
  $('erase-undo').disabled = false;
  dirty = true;
}

function undo() {
  const prev = eraser.undo.pop();
  if (!prev) return;
  eraser.data.data.set(prev);
  $('erase-canvas').getContext('2d').putImageData(eraser.data, 0, 0);
  $('erase-undo').disabled = !eraser.undo.length;
}

const stage = $('erase-stage');
const stagePoint = (e) => {
  const r = stage.getBoundingClientRect();
  return { sx: e.clientX - r.left, sy: e.clientY - r.top };
};
const imagePoint = (e) => {
  const { sx, sy } = stagePoint(e);
  return { x: (sx - view.x) / view.scale, y: (sy - view.y) / view.scale };
};

function moveBrushCursor(e) {
  const cur = $('brush-cursor');
  cur.hidden = eraser.tool === 'wand' || !!gesture?.pan;
  if (cur.hidden) return;
  const { sx, sy } = stagePoint(e);
  cur.style.left = sx + 'px';
  cur.style.top = sy + 'px';
}

stage.onpointerdown = (e) => {
  if (gesture || !eraser.data) return;
  e.preventDefault();
  stage.setPointerCapture(e.pointerId);
  if (e.button === 1 || (e.button === 0 && spaceHeld)) {
    gesture = { pan: { px: e.clientX, py: e.clientY, x: view.x, y: view.y } };
    stage.classList.add('panning');
    moveBrushCursor(e);
    return;
  }
  if (e.button !== 0) return;
  const p = imagePoint(e);
  if (eraser.tool === 'wand') {
    const { width: W, height: H, data } = eraser.data;
    const x = Math.floor(p.x), y = Math.floor(p.y);
    // Outside the image or already transparent: nothing to erase, so no undo copy either.
    if (x < 0 || y < 0 || x >= W || y >= H || data[(y * W + x) * 4 + 3] === 0) return;
    const before = new Uint8ClampedArray(data);
    if (!eraseAt(eraser.data, x, y, settings.tol)) return;
    pushUndo(before);
    $('erase-canvas').getContext('2d').putImageData(eraser.data, 0, 0);
    return;
  }
  gesture = { stroke: { before: new Uint8ClampedArray(eraser.data.data), last: p, changed: false, started: false } };
  strokeTo(p);
};

// The middle button pans; keep the browser's autoscroll from starting.
stage.onmousedown = (e) => { if (e.button === 1) e.preventDefault(); };

stage.onpointermove = (e) => {
  moveBrushCursor(e);
  if (gesture?.pan) {
    const g = gesture.pan;
    view.x = g.x + e.clientX - g.px;
    view.y = g.y + e.clientY - g.py;
    applyView();
  } else if (gesture?.stroke) {
    strokeTo(imagePoint(e));
  }
};

stage.onpointerup = stage.onpointercancel = (e) => {
  if (gesture?.stroke?.changed) pushUndo(gesture.stroke.before);
  gesture = null;
  stage.classList.remove('panning');
  moveBrushCursor(e);
};

stage.onpointerleave = () => { if (!gesture) $('brush-cursor').hidden = true; };

stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (!eraser.data) return;
  const { sx, sy } = stagePoint(e);
  zoomAt(sx, sy, view.scale * Math.exp(-e.deltaY * 0.0015));
}, { passive: false });

for (const b of document.querySelectorAll('[data-tool]')) b.onclick = () => setTool(b.dataset.tool);
$('brush-size').oninput = (e) => setBrush(Number(e.target.value));
$('brush-size').onchange = saveSettings;
$('erase-undo').onclick = undo;
$('zoom-fit').onclick = fitView;

const erasedPng = () => pngBytes($('erase-canvas'));
$('erase-cancel').onclick = () => appWindow.close();
$('erase-new').onclick = () => run(async () => save(await erasedPng(), false, '투명 처리해서 새 이미지로 저장했어요'));
$('erase-overwrite').onclick = () => run(async () => save(await erasedPng(), true, '투명 처리해서 덮어썼어요'));

// ---------- window ----------

addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    appWindow.close();
  } else if (e.key === ' ') {
    // Space pans while held; it must not press a focused button.
    spaceHeld = true;
    stage.classList.add('pan-ready');
  } else if ($('eraser').hidden) {
    return;
  } else if (e.ctrlKey && e.key.toLowerCase() === 'z') {
    undo();
  } else if (e.key === '[' || e.key === ']') {
    const step = settings.brush < 10 ? 1 : Math.round(settings.brush * 0.15);
    setBrush(settings.brush + (e.key === ']' ? step : -step));
    saveSoon();
  } else {
    return;
  }
  e.preventDefault();
}, true);

addEventListener('keyup', (e) => {
  if (e.key !== ' ') return;
  spaceHeld = false;
  stage.classList.remove('pan-ready');
  e.preventDefault();
}, true);

addEventListener('blur', () => { spaceHeld = false; stage.classList.remove('pan-ready'); });

addEventListener('resize', () => {
  if (!$('cropper').hidden) layoutCrop();
  if (!$('eraser').hidden && eraser.data) {
    // Still at "fit": refit to the new size; otherwise keep the user's zoom and position.
    if (view.scale === view.fit) fitView();
  }
  settings.editorW = clamp(Math.round(innerWidth), 400, 4000);
  settings.editorH = clamp(Math.round(innerHeight), 360, 4000);
  saveSoon();
});

// Closing (X, 취소, Esc) asks first when there are unsaved edits.
appWindow.onCloseRequested((e) => { if (!discardOk()) e.preventDefault(); });

listen('editor-open', ({ payload }) => run(() => open(payload)));
onSettingsChanged(() => {}); // keeps tolerance and colors current while open

applyLook();
setTool('wand');
setBrush(settings.brush);
run(() => open(window.__EDIT__));
