'use strict';

// Gallery window (index.html). Settings, toast and look helpers come from common.js.

const { removeBackground, eraseAt, alphaBBox, fitBox, sharpen } = window.imaging;

// Imported images are stored at most this large: enough detail for an
// original-size copy (ORIGINAL_MAX); normal copies shrink to the output size.
const STORE_MAX = 1024;
// Longest side of an original-size copy/drag; the stored file keeps its size.
const ORIGINAL_MAX = 1024;

let tabs = [];
let current = '';
const urls = new Map(); // "tab/name" -> object URL of the full image (recently used only)
const thumbs = new Map(); // "tab/name" -> promise of a thumbnail object URL

// ---------- menu ----------

// `above`: (x, y) is the menu's bottom-left corner, e.g. over the select bar,
// and the menu stays within the room above y. Long menus scroll (CSS overflow).
function showMenu(x, y, items, above) {
  const m = $('menu');
  m.replaceChildren(...items.map(([label, fn]) => {
    const b = el('button', null, label);
    b.onclick = () => { hideMenu(); fn(); };
    return b;
  }));
  m.style.maxHeight = above ? Math.max(120, y - 4) + 'px' : '';
  m.hidden = false;
  m.scrollTop = 0;
  const top = above ? y - m.offsetHeight : y;
  m.style.left = Math.max(4, Math.min(x, innerWidth - m.offsetWidth - 4)) + 'px';
  m.style.top = Math.max(4, Math.min(top, innerHeight - m.offsetHeight - 4)) + 'px';
}
const hideMenu = () => { $('menu').hidden = true; };

// ---------- image pipeline ----------

const canvasOf = (w, h) => {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
};
const pngBlob = (c) => new Promise((res) => c.toBlob(res, 'image/png'));
const pngBytes = async (c) => new Uint8Array(await (await pngBlob(c)).arrayBuffer());

// One large drawImage downscale drops detail (thin lines alias or smear), so
// halve repeatedly while the result stays at least the target size; the
// caller's final draw then scales by less than 2×.
function halveTowards(img, w, h, tw, th) {
  let src = img;
  while (w / 2 >= tw && h / 2 >= th) {
    w = Math.round(w / 2);
    h = Math.round(h / 2);
    const t = canvasOf(w, h);
    const tc = t.getContext('2d');
    tc.imageSmoothingQuality = 'high';
    tc.drawImage(src, 0, 0, w, h);
    src = t;
  }
  return src;
}

// Composites the stored (transparent) image onto the chat background color so
// KakaoTalk cannot add its own white/black backdrop.
function composite(img, original = settings.fit === 'original') {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  let cw, ch, r;
  if (original) {
    // "original": the stored image's own size, no canvas or padding; only images
    // larger than ORIGINAL_MAX are scaled down so the clipboard bitmap stays small.
    const s = Math.min(1, ORIGINAL_MAX / Math.max(w, h));
    cw = Math.max(1, Math.round(w * s));
    ch = Math.max(1, Math.round(h * s));
    r = { x: 0, y: 0, w: cw, h: ch };
  } else {
    cw = ch = settings.size;
    r = fitBox(w, h, cw, settings.pad, settings.fit === 'cover');
  }
  const c = canvasOf(cw, ch);
  const ctx = c.getContext('2d');
  ctx.fillStyle = settings.bg;
  ctx.fillRect(0, 0, cw, ch);
  if (!original && settings.fit === 'cover') {
    ctx.beginPath();
    ctx.rect(r.clip.x, r.clip.y, r.clip.w, r.clip.h);
    ctx.clip();
  }
  const shrunk = r.w < w;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(shrunk ? halveTowards(img, w, h, r.w, r.h) : img, r.x, r.y, r.w, r.h);
  // Downscaling softens edges; an unsharp mask (strength set by the user)
  // restores them. Flat areas (the chat background) are unchanged.
  if (shrunk && settings.sharpen > 0) {
    const id = ctx.getImageData(0, 0, cw, ch);
    sharpen(id.data, cw, ch, settings.sharpen / 100);
    ctx.putImageData(id, 0, 0);
  }
  return c;
}

// Decodes `blob`; `removed` is the background-removed version (trimmed unless
// fit is "original"), or null when `remove` is off or finds no flat background.
async function prepareImage(blob, remove) {
  const bmp = await createImageBitmap(blob);
  const original = canvasOf(bmp.width, bmp.height);
  const ctx = original.getContext('2d');
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  if (!remove) return { original, removed: null };

  const data = ctx.getImageData(0, 0, original.width, original.height);
  if (!removeBackground(data, settings.tol)) return { original, removed: null };
  // Nothing opaque left (e.g. a frame around an already transparent inside).
  const b = alphaBBox(data);
  if (!b) return { original, removed: null };
  let removed;
  if (settings.fit === 'original') {
    removed = canvasOf(data.width, data.height);
    removed.getContext('2d').putImageData(data, 0, 0);
  } else {
    removed = canvasOf(b.w, b.h);
    removed.getContext('2d').putImageData(data, -b.x, -b.y, b.x, b.y, b.w, b.h);
  }
  return { original, removed };
}

// PNG bytes as stored: longest side capped at STORE_MAX unless fit is "original".
async function storedPng(c) {
  const scale = settings.fit === 'original' ? 1 : Math.min(1, STORE_MAX / Math.max(c.width, c.height));
  if (scale < 1) {
    const w = Math.max(1, Math.round(c.width * scale));
    const h = Math.max(1, Math.round(c.height * scale));
    const t = canvasOf(w, h);
    const ctx = t.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(halveTowards(c, c.width, c.height, w, h), 0, 0, w, h);
    c = t;
  }
  return pngBytes(c);
}

// ---------- gallery files ----------

// Cells and tab icons show thumbnails made in memory at the cell's size in
// device pixels: stored images can be up to 1024 px, and decoding hundreds of
// those at full size takes a lot of memory. Full images are read on demand.
const THUMB = Math.ceil(70 * Math.max(1, devicePixelRatio));
const THUMB_JOBS = 4; // full-size decodes at once while making thumbnails
const FULL_CACHE = 24; // full images kept as object URLs, most recently used
let thumbJobs = 0;
const thumbQueue = [];
const badThumbs = new Set(); // keys already reported, so a broken file is toasted once

// Full-size object URL; the least recently used beyond FULL_CACHE are dropped.
async function imageUrl(tab, name) {
  const key = tab + '/' + name;
  let url = urls.get(key);
  if (!url) {
    const bytes = await invoke('read_image', { tab, name });
    url = urls.get(key) ?? URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
  }
  urls.delete(key);
  urls.set(key, url);
  for (const [k, u] of urls) {
    if (urls.size <= FULL_CACHE) break;
    URL.revokeObjectURL(u);
    urls.delete(k);
  }
  return url;
}

// Decoded full-size image for copy, drag, crop and erase.
async function loadImage(tab, name) {
  const img = new Image();
  img.src = await imageUrl(tab, name);
  await img.decode();
  return img;
}

function thumbUrl(tab, name) {
  const key = tab + '/' + name;
  let p = thumbs.get(key);
  if (!p) {
    p = queueThumb(() => makeThumb(tab, name));
    // A failed read (e.g. a file still being copied) is retried on the next render.
    p.catch(() => { if (thumbs.get(key) === p) thumbs.delete(key); });
    thumbs.set(key, p);
  }
  return p;
}

// Sets `img` to the thumbnail; an unreadable file stays an empty cell.
function showThumb(img, tab, name) {
  thumbUrl(tab, name).then((u) => { img.src = u; }, (e) => {
    const key = tab + '/' + name;
    if (badThumbs.has(key)) return;
    badThumbs.add(key);
    toast(`${name}: ${e}`, true);
  });
}

// Bounds how many full-size images are decoded at once for thumbnails.
async function queueThumb(job) {
  while (thumbJobs >= THUMB_JOBS) await new Promise((res) => thumbQueue.push(res));
  thumbJobs++;
  try {
    return await job();
  } finally {
    thumbJobs--;
    thumbQueue.shift()?.();
  }
}

// Short side scaled to THUMB, so both contain and cover fill the cell sharply.
async function makeThumb(tab, name) {
  const blob = new Blob([await invoke('read_image', { tab, name })], { type: 'image/png' });
  const bmp = await createImageBitmap(blob);
  const s = THUMB / Math.min(bmp.width, bmp.height);
  if (s >= 1) {
    bmp.close();
    return URL.createObjectURL(blob);
  }
  const w = Math.max(1, Math.round(bmp.width * s));
  const h = Math.max(1, Math.round(bmp.height * s));
  const c = canvasOf(w, h);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(halveTowards(bmp, bmp.width, bmp.height, w, h), 0, 0, w, h);
  bmp.close();
  return URL.createObjectURL(await pngBlob(c));
}

// Drops cached images whose "tab/name" key passes `test` (all by default),
// e.g. after files were replaced, moved or deleted.
function forgetImages(test = () => true) {
  for (const [key, url] of urls) {
    if (test(key)) { URL.revokeObjectURL(url); urls.delete(key); }
  }
  for (const [key, p] of thumbs) {
    if (test(key)) { p.then(URL.revokeObjectURL, () => {}); thumbs.delete(key); }
  }
}

// Set by our own image writes (which forget what they replace themselves), so
// the poll noticing them refreshes without dropping every cached image.
let ownWrite = false;

// PNG sent as the raw body with names in headers: no per-byte JSON serialization.
async function saveImage(tab, png) {
  ownWrite = true;
  return invoke('save_image', png, { headers: { tab: encodeURIComponent(tab) } });
}

async function replaceImage(tab, name, png) {
  ownWrite = true;
  await invoke('replace_image', png, { headers: { tab: encodeURIComponent(tab), name: encodeURIComponent(name) } });
  forgetImages((key) => key === tab + '/' + name);
}

// Gallery fingerprint as of the last refresh; see the folder watch below.
let stamp = '';

async function refresh() {
  // Stamp before listing so a change landing in between is caught by the next poll.
  stamp = await invoke('gallery_stamp');
  ownWrite = false;
  tabs = await invoke('list_tabs');
  if (!tabs.some((t) => t.name === current)) {
    current = '';
    if (selection) endSelection();
  }
  if (selection) {
    const files = new Set(tabs.find((t) => t.name === current).files);
    for (const name of selection) if (!files.has(name)) selection.delete(name);
    renderSelectBar();
  }
  renderSubtabs();
  await Promise.all([renderPacks(), renderGrid()]);
}

// Picks up changes made outside the app (files copied in via Explorer, edits,
// new folders) by polling the folder fingerprint; avoids a file-watcher crate.
const WATCH_MS = 1500;
let watching = false;
function watchGallery() {
  setInterval(async () => {
    // Skip while minimized or while a tab name is being edited (refresh would drop the input).
    if (watching || document.hidden || document.querySelector('.pack-input')) return;
    watching = true;
    try {
      if (await invoke('gallery_stamp') === stamp) return;
      // Files may have been overwritten under the same name, so drop cached images.
      if (!ownWrite) forgetImages();
      await refresh();
    } catch {
      stamp = ''; // e.g. a file still being copied; retry on the next tick
    } finally {
      watching = false;
    }
  }, WATCH_MS);
}

// ---------- recent / favorites ----------

// Like KakaoTalk's first pack: 최근 사용 (copied or dragged out, newest first) and
// 즐겨찾기 (right-click → 즐겨찾기 추가). Entries are "tab/name" keys (neither part
// can contain "/") relative to the gallery folder, saved in <data>/lists.json.
// Missing files are hidden rather than dropped, so switching the gallery folder
// back brings them back; files the app itself moves, renames or deletes are rekeyed.
const RECENT_MAX = 40;
const lists = { recent: [], favorites: [] };
let listsOpen = false; // the 최근/즐겨찾기 pack is shown instead of a tab
let listTab = 'recent'; // 'recent' | 'favorites'

const keyOf = (tab, name) => tab + '/' + name;
const splitKey = (key) => ({ tab: key.slice(0, key.indexOf('/')), name: key.slice(key.indexOf('/') + 1) });

async function loadLists() {
  try {
    const v = JSON.parse((await invoke('load_lists')) || '{}');
    for (const k of Object.keys(lists)) {
      if (Array.isArray(v[k])) lists[k] = v[k].filter((x) => typeof x === 'string' && x.includes('/'));
    }
  } catch {
    // Unreadable file: start with empty lists; the next save rewrites it.
  }
}

const saveLists = () => invoke('save_lists', { json: JSON.stringify(lists) }).catch(showError);

function markUsed(tab, name) {
  const key = keyOf(tab, name);
  lists.recent = [key, ...lists.recent.filter((k) => k !== key)].slice(0, RECENT_MAX);
  saveLists();
}

const isFavorite = (tab, name) => lists.favorites.includes(keyOf(tab, name));

function toggleFavorite(tab, name) {
  const key = keyOf(tab, name);
  const on = !lists.favorites.includes(key);
  lists.favorites = on ? [key, ...lists.favorites] : lists.favorites.filter((k) => k !== key);
  saveLists();
  toast(on ? '즐겨찾기에 추가했어요' : '즐겨찾기에서 뺐어요');
  if (listsOpen) renderGrid();
}

function forgetRecent(tab, name) {
  const key = keyOf(tab, name);
  lists.recent = lists.recent.filter((k) => k !== key);
  saveLists();
  renderGrid();
}

// `map(key)` returns the new key, or null to drop the entry.
function rekeyLists(map) {
  let changed = false;
  for (const k of Object.keys(lists)) {
    const next = [...new Set(lists[k].map(map).filter(Boolean))];
    if (next.length !== lists[k].length || next.some((x, i) => x !== lists[k][i])) {
      lists[k] = next;
      changed = true;
    }
  }
  if (changed) saveLists();
}

function renderSubtabs() {
  $('subtabs').hidden = !listsOpen;
  for (const b of $('subtabs').children) b.classList.toggle('on', b.dataset.list === listTab);
}

for (const b of $('subtabs').children) {
  b.onclick = () => { listTab = b.dataset.list; renderSubtabs(); renderGrid(); };
}

// ---------- tabs ----------

let shownPack; // pack last scrolled into view, so a poll refresh keeps the user's scroll

async function renderPacks() {
  const nav = $('packs');
  const top = nav.scrollTop;
  const lb = el('button', 'pack pack-lists' + (listsOpen ? ' on' : ''));
  lb.title = '최근 사용 · 즐겨찾기';
  lb.append($('tpl-lists-icon').content.cloneNode(true));
  lb.onclick = () => {
    if (selection) endSelection();
    listsOpen = true;
    renderSubtabs();
    renderPacks();
    renderGrid();
  };
  const nodes = [lb];
  for (const t of tabs) {
    const b = el('button', 'pack' + (!listsOpen && t.name === current ? ' on' : ''));
    b.title = t.name || '기본';
    if (t.files.length) {
      const img = el('img');
      showThumb(img, t.name, t.files[0]);
      b.append(img);
    } else {
      b.append(el('span', 'pack-text', (t.name || '기본').slice(0, 2)));
    }
    b.onclick = () => { if (selection) endSelection(); listsOpen = false; current = t.name; run(refresh); };
    if (t.name) {
      b.oncontextmenu = (e) => showMenu(e.clientX, e.clientY, [
        ['이름 변경', () => editTabName(b, t.name, async (name) => {
          if (name === t.name) return;
          await invoke('rename_tab', { from: t.name, to: name });
          forgetImages((key) => key.startsWith(t.name + '/'));
          rekeyLists((key) => (key.startsWith(t.name + '/') ? name + key.slice(t.name.length) : key));
          if (current === t.name) current = name;
        })],
        ['탭 삭제 (빈 탭만)', () => run(async () => { await invoke('delete_tab', { name: t.name }); await refresh(); })],
      ]);
    }
    nodes.push(b);
  }
  const add = el('button', 'pack pack-add', '+');
  add.title = '탭 추가';
  add.onclick = () => editTabName(add, '', async (name) => {
    await invoke('create_tab', { name });
    if (selection) endSelection();
    listsOpen = false;
    current = name;
  });
  nodes.push(add);
  nav.replaceChildren(...nodes);
  nav.scrollTop = top;
  const shown = listsOpen ? null : current;
  if (shown !== shownPack) {
    shownPack = shown;
    nav.querySelector('.pack.on')?.scrollIntoView({ block: 'nearest' });
  }
}

// The tab bar shows 1–3 rows (settings.packRows) and scrolls beyond, like
// KakaoTalk; the handle under it resizes live and snaps to whole rows on release.
const PACK_ROW = 40; // 34px pack + 6px gap
const packsHeight = (rows) => rows * PACK_ROW + 10; // + 16px padding − the last gap

$('packs-handle').onpointerdown = (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  const handle = e.currentTarget;
  const nav = $('packs');
  const startY = e.clientY;
  // From the set rows height (not the shown one, which is lower when the packs fit
  // in fewer rows), so a click without a drag keeps the setting.
  const start = packsHeight(settings.packRows);
  let h = start;
  handle.setPointerCapture(e.pointerId);
  nav.classList.add('resizing');
  handle.onpointermove = (m) => {
    h = clamp(start + m.clientY - startY, packsHeight(1), packsHeight(3));
    nav.style.maxHeight = h + 'px';
  };
  handle.onpointerup = handle.onpointercancel = () => {
    handle.onpointermove = handle.onpointerup = handle.onpointercancel = null;
    nav.classList.remove('resizing');
    nav.style.maxHeight = ''; // back to the CSS rows height, which animates the snap
    const rows = clamp(Math.round((h - 10) / PACK_ROW), 1, 3);
    if (rows === settings.packRows) return;
    settings.packRows = rows;
    applyLook();
    saveSettings();
  };
};

// Swaps `node` for an inline name input; Enter/blur submits, Escape cancels.
function editTabName(node, initial, submit) {
  const input = el('input', 'pack-input');
  input.placeholder = '탭 이름';
  input.value = initial;
  node.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (ok) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (ok && name) await run(() => submit(name));
    await run(refresh);
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  };
  input.onblur = () => finish(true);
}

// ---------- grid ----------

// Cells of the open tab, or of 최근 사용 / 즐겨찾기 (only files that still exist).
function gridItems() {
  if (listsOpen) {
    const all = new Set(tabs.flatMap((t) => t.files.map((f) => keyOf(t.name, f))));
    return lists[listTab].filter((k) => all.has(k)).map(splitKey);
  }
  const tab = tabs.find((t) => t.name === current);
  return tab ? tab.files.map((name) => ({ tab: tab.name, name })) : [];
}

const EMPTY = {
  tab: '이미지를 끌어다 놓거나\nCtrl+V로 붙여넣으세요',
  recent: '복사하거나 끌어다 쓴 이모티콘이\n여기에 모여요',
  favorites: '이모티콘을 우클릭 → 즐겨찾기 추가로\n모아 보세요',
};

async function renderGrid() {
  const grid = $('grid');
  const items = gridItems();
  hidePeek();
  if (!items.length) {
    grid.replaceChildren(el('p', 'empty', EMPTY[listsOpen ? listTab : 'tab']));
    return;
  }
  grid.replaceChildren(...items.map(({ tab, name }) => {
    const cell = el('button', 'cell' + (selection?.has(name) ? ' selected' : ''));
    const img = el('img');
    showThumb(img, tab, name);
    img.draggable = false;
    cell.append(img);
    const copy = (original) => run(async () => {
      await copyImage(await loadImage(tab, name), cell, original);
      markUsed(tab, name);
    });
    const open = (view) => run(async () => view(tab, name, await loadImage(tab, name)));
    cell.onclick = (e) => {
      if (dragged) return;
      if (selection) toggleSelected(name, cell);
      // Ctrl+click = 원본 크기로 복사; otherwise the global fit setting decides.
      else copy(e.ctrlKey || undefined);
    };
    cell.onpointerdown = (e) => {
      hidePeek();
      if (e.button !== 0) return;
      if (!selection) dragFrom = { x: e.clientX, y: e.clientY, tab, name };
      clearTimeout(pressTimer);
      // Multi-select works within one tab only, so not in 최근 사용 / 즐겨찾기.
      if (listsOpen) return;
      pressTimer = setTimeout(() => {
        if (selection) return;
        // Long press: enter multi-select with this cell; swallow the click that follows.
        dragFrom = null;
        dragged = true;
        selection = new Set();
        toggleSelected(name, cell);
      }, LONG_PRESS_MS);
    };
    cell.oncontextmenu = (e) => {
      hidePeek();
      if (selection) return;
      showMenu(e.clientX, e.clientY, [
        ['복사', () => copy()],
        ['원본 크기로 복사 (Ctrl+클릭)', () => copy(true)],
        [isFavorite(tab, name) ? '즐겨찾기 해제' : '즐겨찾기 추가', () => toggleFavorite(tab, name)],
        ...(listsOpen && listTab === 'recent' ? [['최근 사용에서 빼기', () => forgetRecent(tab, name)]] : []),
        ['자르기', () => open(openCropper)],
        ['투명 처리 (클릭해서 지우기)', () => open(openEraser)],
        ...(listsOpen ? [] : [
          ['여러 개 선택', () => { selection = new Set(); toggleSelected(name, cell); }],
          ['삭제', () => run(() => deleteImages(tab, [name]))],
        ]),
      ]);
    };
    cell.onpointerenter = (e) => { if (e.pointerType === 'mouse') schedulePeek(cell, tab, name); };
    cell.onpointerleave = hidePeek;
    return cell;
  }));
}

// ---------- hover preview ----------

// Hovering a cell briefly shows an enlarged copy above or below it, so small
// details can be checked without opening the crop view.
const PEEK_DELAY_MS = 350;
const PEEK_MAX = 220;
const PEEK_GAP = 6;
let peekTimer;
let peekSeq = 0; // bumped on hide so a late full-size load cannot reopen the preview

function schedulePeek(cell, tab, name) {
  hidePeek();
  const seq = peekSeq;
  // The cell shows a thumbnail; the enlarged view needs the full image.
  peekTimer = setTimeout(() => run(async () => {
    const src = await imageUrl(tab, name);
    if (seq === peekSeq) showPeek(cell, src);
  }), PEEK_DELAY_MS);
}

function showPeek(cell, src) {
  if (!cell.isConnected) return;
  const r = cell.getBoundingClientRect();
  const above = r.top - PEEK_GAP * 2;
  const below = innerHeight - r.bottom - PEEK_GAP * 2;
  const size = Math.min(PEEK_MAX, innerWidth - PEEK_GAP * 2, Math.max(above, below));
  if (size <= r.width) return; // no room for anything bigger than the cell itself
  const peek = $('peek');
  peek.firstElementChild.src = src;
  Object.assign(peek.style, {
    width: size + 'px',
    height: size + 'px',
    left: Math.max(PEEK_GAP, Math.min(r.left + r.width / 2 - size / 2, innerWidth - size - PEEK_GAP)) + 'px',
    top: (below >= above ? r.bottom + PEEK_GAP : r.top - PEEK_GAP - size) + 'px',
  });
  peek.hidden = false;
}

function hidePeek() {
  clearTimeout(peekTimer);
  peekSeq++;
  $('peek').hidden = true;
}
$('grid').addEventListener('scroll', hidePeek);

// ---------- multi-select (long press) ----------

const LONG_PRESS_MS = 450;
let pressTimer;
let selection = null; // Set of file names in the current tab while selecting

function toggleSelected(name, cell) {
  if (selection.has(name)) selection.delete(name);
  else selection.add(name);
  cell.classList.toggle('selected', selection.has(name));
  renderSelectBar();
}

function endSelection() {
  selection = null;
  hideMenu(); // e.g. the "이동" targets, which act on the selection
  $('selectbar').hidden = true;
  document.querySelectorAll('.cell.selected').forEach((c) => c.classList.remove('selected'));
}

function renderSelectBar() {
  $('selectbar').hidden = false;
  $('sel-count').textContent = `${selection.size}개 선택`;
  $('sel-move').disabled = $('sel-delete').disabled = selection.size === 0;
}

async function deleteImages(tab, names) {
  for (const name of names) {
    await invoke('delete_image', { tab, name });
    forgetImages((key) => key === tab + '/' + name);
  }
  const gone = new Set(names.map((n) => keyOf(tab, n)));
  rekeyLists((key) => (gone.has(key) ? null : key));
  await refresh();
}

$('sel-done').onclick = endSelection;
$('sel-all').onclick = () => {
  const tab = tabs.find((t) => t.name === current);
  const all = selection.size === tab.files.length;
  selection = new Set(all ? [] : tab.files);
  document.querySelectorAll('.cell').forEach((c, i) => c.classList.toggle('selected', selection.has(tab.files[i])));
  renderSelectBar();
};
$('sel-delete').onclick = () => run(async () => {
  const names = [...selection];
  await deleteImages(current, names);
  endSelection();
  toast(`${names.length}개 삭제했어요`);
});
$('sel-move').onclick = (e) => {
  e.stopPropagation(); // the global click would close the menu right away
  const r = e.currentTarget.getBoundingClientRect();
  const from = current;
  const names = [...selection];
  const targets = tabs.filter((t) => t.name !== from);
  if (!targets.length) { toast('옮길 다른 탭이 없어요. 탭 줄 끝의 + 로 탭을 먼저 만드세요', true); return; }
  showMenu(r.left, r.top - 8, targets.map((t) => [`→ ${t.name || '기본'}`, () => run(async () => {
    const moved = new Map();
    for (const name of names) {
      moved.set(keyOf(from, name), keyOf(t.name, await invoke('move_image', { from, name, to: t.name })));
      forgetImages((key) => key === from + '/' + name);
    }
    rekeyLists((key) => moved.get(key) ?? key);
    endSelection();
    await refresh();
    toast(`${names.length}개를 '${t.name || '기본'}' 탭으로 옮겼어요`);
  })]), true);
};

// ---------- crop ----------

// Crop rectangle in source-image pixels; the box on screen is derived from it.
// The box may extend past the image inside a square "frame" of the image's long
// side, so a wide/tall image can be squared without losing anything; the extra
// area stays transparent and is filled with the chat background on copy.
const crop = { tab: '', name: '', img: null, x: 0, y: 0, w: 0, h: 0, scale: 1, ox: 0, oy: 0, frame: null };
const MIN_CROP = 8;

function openCropper(tab, name, img) {
  const iw = img.naturalWidth, ih = img.naturalHeight, side = Math.max(iw, ih);
  const frame = { x: (iw - side) / 2, y: (ih - side) / 2, w: side, h: side };
  Object.assign(crop, { tab, name, img, frame });
  $('crop-img').src = img.src;
  $('cropper').hidden = false;
  // Default: the largest centered square that stays inside the image.
  const inner = Math.min(iw, ih);
  Object.assign(crop, { x: (iw - inner) / 2, y: (ih - inner) / 2, w: inner, h: inner });
  if (!$('crop-square').checked) Object.assign(crop, { x: 0, y: 0, w: iw, h: ih });
  layoutCrop();
}

function closeCropper() {
  $('cropper').hidden = true;
  $('crop-img').removeAttribute('src');
  crop.img = null;
}

// Room around the frame so handles on its edge are not clipped by the stage.
const CROP_INSET = 12;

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

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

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
    drawCropBox();
  };
  box.onpointerup = () => { box.onpointermove = box.onpointerup = null; };
};

$('crop-square').onchange = (e) => {
  if (!e.target.checked) return;
  const side = Math.min(crop.w, crop.h);
  Object.assign(crop, { x: crop.x + (crop.w - side) / 2, y: crop.y + (crop.h - side) / 2, w: side, h: side });
  drawCropBox();
};

$('crop-cancel').onclick = closeCropper;

function croppedPng() {
  const x = Math.round(crop.x), y = Math.round(crop.y);
  const w = Math.max(1, Math.round(crop.w)), h = Math.max(1, Math.round(crop.h));
  const c = canvasOf(w, h);
  // Areas of the box outside the image stay transparent.
  c.getContext('2d').drawImage(crop.img, -x, -y);
  return pngBytes(c);
}

$('crop-new').onclick = () => run(async () => {
  await saveImage(crop.tab, await croppedPng());
  closeCropper();
  await refresh();
  toast('잘라서 새 이미지로 저장했어요');
});
$('crop-overwrite').onclick = () => run(async () => {
  await replaceImage(crop.tab, crop.name, await croppedPng());
  closeCropper();
  await refresh();
  toast('잘라서 덮어썼어요');
});

// ---------- magic-wand erase ----------

// Clicked areas become transparent (e.g. the inside of a letter "ㅇ", which the
// automatic removal keeps on white backgrounds to protect eyes and teeth).
// Previewed on the chat background (CSS), like the gallery.
const eraser = { tab: '', name: '', data: null, undo: [] };
const ERASE_UNDO = 20; // each step holds a full RGBA copy of the image

function openEraser(tab, name, img) {
  const c = $('erase-canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  Object.assign(eraser, { tab, name, data: ctx.getImageData(0, 0, c.width, c.height), undo: [] });
  $('erase-undo').disabled = true;
  $('eraser').hidden = false;
  layoutEraser();
}

function closeEraser() {
  $('eraser').hidden = true;
  Object.assign(eraser, { data: null, undo: [] });
  const c = $('erase-canvas');
  c.width = c.height = 0; // frees the canvas pixels
}

function layoutEraser() {
  const c = $('erase-canvas');
  const stage = $('erase-stage').getBoundingClientRect();
  const s = Math.min(stage.width / c.width, stage.height / c.height);
  Object.assign(c.style, {
    width: c.width * s + 'px', height: c.height * s + 'px',
    left: (stage.width - c.width * s) / 2 + 'px', top: (stage.height - c.height * s) / 2 + 'px',
  });
}

$('erase-canvas').onclick = (e) => {
  const c = e.currentTarget, r = c.getBoundingClientRect();
  const x = clamp(Math.floor((e.clientX - r.left) * c.width / r.width), 0, c.width - 1);
  const y = clamp(Math.floor((e.clientY - r.top) * c.height / r.height), 0, c.height - 1);
  const { data } = eraser.data;
  // Already transparent: nothing to erase, so no undo copy either.
  if (data[(y * c.width + x) * 4 + 3] === 0) return;
  const before = new Uint8ClampedArray(data);
  if (!eraseAt(eraser.data, x, y, settings.tol)) return;
  if (eraser.undo.push(before) > ERASE_UNDO) eraser.undo.shift();
  $('erase-undo').disabled = false;
  c.getContext('2d').putImageData(eraser.data, 0, 0);
};

$('erase-undo').onclick = () => {
  const prev = eraser.undo.pop();
  if (!prev) return;
  eraser.data.data.set(prev);
  $('erase-canvas').getContext('2d').putImageData(eraser.data, 0, 0);
  $('erase-undo').disabled = !eraser.undo.length;
};

$('erase-cancel').onclick = closeEraser;

$('erase-new').onclick = () => run(async () => {
  await saveImage(eraser.tab, await pngBytes($('erase-canvas')));
  closeEraser();
  await refresh();
  toast('새 이미지로 저장했어요');
});
$('erase-overwrite').onclick = () => run(async () => {
  await replaceImage(eraser.tab, eraser.name, await pngBytes($('erase-canvas')));
  closeEraser();
  await refresh();
  toast('투명 처리해서 덮어썼어요');
});

// ---------- copy / drag out ----------

async function copyImage(img, cell, original) {
  const c = composite(img, original);
  const { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height);
  // Raw body instead of a JSON number array: no per-byte serialization.
  await invoke('copy_image', new Uint8Array(data.buffer), { headers: { width: String(c.width), height: String(c.height) } });
  cell.classList.remove('copied');
  void cell.offsetWidth;
  cell.classList.add('copied');
  toast('복사했어요 · 카톡에서 Ctrl+V');
}

// Dragging a cell out of the window starts a native file drag of the composited
// PNG, which KakaoTalk accepts like a file dropped from Explorer.
const DRAG_THRESHOLD = 6;
let dragFrom = null; // pointer-down position and file of a cell
let dragged = false; // suppresses the click (copy) that may follow a drag
let draggingOut = false; // our own outgoing drag must not trigger import

function startDragOut(e) {
  if (!dragFrom || !(e.buttons & 1)) return;
  if (Math.hypot(e.clientX - dragFrom.x, e.clientY - dragFrom.y) < DRAG_THRESHOLD) return;
  const { tab, name } = dragFrom;
  clearTimeout(pressTimer);
  dragFrom = null;
  dragged = true;
  draggingOut = true;
  run(async () => {
    await invoke('start_drag', await pngBytes(composite(await loadImage(tab, name))));
    markUsed(tab, name);
  });
}

// ---------- import ----------

// Background chooser shown when removal found a flat background (setting "ask"):
// both versions previewed on the chat background. Resolves { choice, rest }:
// choice "removed" | "original" | null (skip), rest = same for the remaining images.
let chooseResolve = null;

function chooseBackground(original, removed, remaining) {
  $('choose-removed-img').replaceChildren(removed);
  $('choose-original-img').replaceChildren(original);
  $('choose-rest').checked = false;
  $('choose-rest-count').textContent = remaining;
  $('choose-rest-row').hidden = remaining === 0;
  $('chooser').hidden = false;
  $('choose-removed').focus();
  return new Promise((res) => { chooseResolve = res; });
}

function closeChooser(choice) {
  $('chooser').hidden = true;
  $('choose-removed-img').replaceChildren();
  $('choose-original-img').replaceChildren();
  chooseResolve({ choice, rest: $('choose-rest').checked });
  chooseResolve = null;
}

$('choose-removed').onclick = () => closeChooser('removed');
$('choose-original').onclick = () => closeChooser('original');
$('choose-cancel').onclick = () => closeChooser(null);

// Imports run one batch at a time so a paste during the chooser waits its turn.
// The tab is the one shown when the images were pasted or dropped.
let importQueue = Promise.resolve();
function importBlobs(blobs) {
  const images = blobs.filter((b) => b && b.type.startsWith('image/'));
  if (!images.length) return;
  const tab = current;
  importQueue = importQueue.then(() => importImages(images, tab)).catch(showError);
}

async function importImages(images, tab) {
  let ok = 0;
  let remembered; // undefined: ask; otherwise the choice for the remaining images
  for (const [i, blob] of images.entries()) {
    try {
      const remove = settings.removeBg !== 'never' && remembered !== 'original';
      const { original, removed } = await prepareImage(blob, remove);
      let c = original;
      if (removed) {
        let choice = settings.removeBg === 'always' ? 'removed' : remembered;
        if (choice === undefined) {
          const r = await chooseBackground(original, removed, images.length - 1 - i);
          choice = r.choice;
          // "Skip, and the rest too" drops the whole remaining batch.
          if (r.rest && !choice) break;
          if (r.rest) remembered = choice;
        }
        if (!choice) continue;
        if (choice === 'removed') c = removed;
      }
      await saveImage(tab, await storedPng(c));
      ok++;
    } catch (e) {
      toast(`${blob.name || '이미지'}: ${e}`, true);
    }
  }
  await refresh();
  // From 최근 사용 / 즐겨찾기 the images went to the last open tab, which is not shown.
  if (ok) toast(listsOpen ? `'${tab || '기본'}' 탭에 ${ok}개 추가했어요` : `${ok}개 추가했어요`);
}

// Opens the current tab's folder; PNGs put there show up via the folder watch.
$('btn-add').onclick = () => run(() => invoke('reveal_gallery', { tab: current }));

// ---------- dock beside the KakaoTalk chat room ----------

async function setDock(on) {
  await invoke('set_dock', { on, left: settings.dockSide === 'left' });
  settings.dock = on;
  showDock();
}
function showDock() {
  $('btn-dock').classList.toggle('on', settings.dock);
  $('btn-dock').title = settings.dock ? '카톡 채팅방에서 떼기' : '카톡 채팅방 옆에 붙이기';
}
$('btn-dock').onclick = () => run(async () => {
  await setDock(!settings.dock);
  saveSettings();
});

$('btn-settings').onclick = () => run(() => invoke('open_settings'));

// The settings window saves; the gallery applies what needs the backend.
onSettingsChanged((prev) => {
  if (settings.dock !== prev.dock || settings.dockSide !== prev.dockSide) run(() => setDock(settings.dock));
  if (settings.autostart !== prev.autostart) run(() => invoke('set_autostart', { on: settings.autostart }));
  if (settings.dir !== prev.dir) {
    forgetImages();
    if (selection) endSelection();
    current = '';
    run(refresh);
  }
});

// ---------- window-wide input ----------

// One key handler so overlays close in order: chooser, then crop/erase, then
// the menu, then multi-select. Capture phase: it runs before any focused control.
addEventListener('keydown', (e) => {
  if (!$('chooser').hidden) {
    if (e.key === 'Escape') {
      closeChooser(null);
    } else if (e.key === 'Enter') {
      // Enter on the other buttons keeps its native meaning (원본 그대로 / 건너뛰기).
      const f = document.activeElement;
      if (f?.closest('#chooser button') && f.id !== 'choose-removed') return;
      closeChooser('removed');
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (e.key !== 'Escape') return;
  if (!$('cropper').hidden) closeCropper();
  else if (!$('eraser').hidden) closeEraser();
  else if (!$('menu').hidden) hideMenu();
  else if (selection) endSelection();
}, true);

// Clicks inside the menu (its scrollbar) keep it open; its items close it themselves.
addEventListener('click', (e) => { if (!e.target.closest('#menu')) hideMenu(); });
addEventListener('blur', () => { hideMenu(); hidePeek(); });
addEventListener('resize', () => {
  if (!$('cropper').hidden) layoutCrop();
  if (!$('eraser').hidden) layoutEraser();
});
addEventListener('pointerdown', () => { dragged = false; draggingOut = false; }, true);
addEventListener('pointerup', () => { clearTimeout(pressTimer); dragFrom = null; });
addEventListener('pointermove', startDragOut);

document.addEventListener('paste', (e) => {
  if (e.target.closest('input')) return;
  const files = [...e.clipboardData.items].filter((i) => i.type.startsWith('image/')).map((i) => i.getAsFile());
  if (files.length) { e.preventDefault(); importBlobs(files); }
});

let dragDepth = 0;
addEventListener('dragenter', (e) => { e.preventDefault(); if (draggingOut) return; dragDepth++; $('drop').hidden = false; });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  if (!draggingOut) importBlobs([...e.dataTransfer.files]);
  draggingOut = false;
});

// ---------- start ----------

(async () => {
  applyLook();
  // Persist a schema step right away so it runs only once (see common.js).
  if (settingsMigrated) saveSettings();
  showDock();
  await run(async () => {
    try {
      await invoke('open_gallery', { dir: settings.dir || null });
    } catch (e) {
      toast(`갤러리 폴더를 열 수 없어 기본 폴더를 써요: ${e}`, true);
      await invoke('open_gallery', { dir: null });
    }
    // Always: it also shows a window that was started hidden by autostart.
    await setDock(settings.dock);
    // Rewrites the Run entry so a moved exe keeps starting.
    if (settings.autostart) await invoke('set_autostart', { on: true });
    if (settings.updateCheck) {
      checkUpdate().then((tag) => tag && toast(`새 버전 ${tag} 이(가) 있어요 · 설정에서 업데이트할 수 있어요`, false, 8000)).catch(() => {});
    }
    await loadLists();
    await refresh();
  });
  watchGallery();
})();
