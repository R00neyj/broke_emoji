// Pure pixel operations on ImageData-like objects ({ width, height, data: RGBA bytes }).
// No DOM access here so the logic can be exercised outside the webview.
(function (exports) {
  'use strict';

  // Max per-channel deviation for a border pixel to count as "flat" background.
  // Screenshot backgrounds repeat the exact same color; dark photo edges only look flat.
  const FLAT = 2;

  const dist = (d, i, c) =>
    Math.max(Math.abs(d[i] - c[0]), Math.abs(d[i + 1] - c[1]), Math.abs(d[i + 2] - c[2]));

  // 4-neighbours of pixel p (left, right, up, down) written by `neighbours`.
  // Shared scratch, read right after the call; saves a closure per pixel.
  const NB = new Int32Array(4);
  function neighbours(p, W, N) {
    let n = 0;
    const x = p % W;
    if (x > 0) NB[n++] = p - 1;
    if (x < W - 1) NB[n++] = p + 1;
    if (p >= W) NB[n++] = p - W;
    if (p < N - W) NB[n++] = p + W;
    return n;
  }

  // Breadth-first flood: takes the marked seeds queued in buf[head, tail) and
  // appends every unmarked 4-neighbour passing `test`, marking it. Returns the
  // new tail; the area found is buf[head, tail) in visiting order.
  function grow(W, N, mark, buf, head, tail, test) {
    while (head < tail) {
      const p = buf[head++];
      for (let n = neighbours(p, W, N), k = 0; k < n; k++) {
        const q = NB[k];
        if (!mark[q] && test(q)) { mark[q] = 1; buf[tail++] = q; }
      }
    }
    return tail;
  }

  // Bit per frame side the pixel lies on: 1 top, 2 bottom, 4 left, 8 right.
  function sideOf(p, W, H) {
    const x = p % W, y = (p - x) / W;
    return (y === 0 ? 1 : 0) | (y === H - 1 ? 2 : 0) | (x === 0 ? 4 : 0) | (x === W - 1 ? 8 : 0);
  }
  const sideCount = (m) => (m & 1) + ((m >> 1) & 1) + ((m >> 2) & 1) + ((m >> 3) & 1);

  function borderPixels(W, H) {
    const out = [];
    for (let x = 0; x < W; x++) out.push(x, (H - 1) * W + x);
    for (let y = 1; y < H - 1; y++) out.push(y * W, y * W + W - 1);
    return out;
  }

  // Most common opaque border color, or null when the border is already transparent.
  function borderColor(img) {
    const { width: W, height: H, data: d } = img;
    const border = borderPixels(W, H);
    const buckets = new Map();
    let transparent = 0;
    for (const p of border) {
      const i = p * 4;
      if (d[i + 3] < 250) { transparent++; continue; }
      const key = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
      const b = buckets.get(key);
      if (b) { b.n++; b.r += d[i]; b.g += d[i + 1]; b.b += d[i + 2]; }
      else buckets.set(key, { n: 1, r: d[i], g: d[i + 1], b: d[i + 2] });
    }
    if (transparent > border.length * 0.1) return null;
    let best = null;
    for (const b of buckets.values()) if (!best || b.n > best.n) best = b;
    return best && { color: [best.r / best.n, best.g / best.n, best.b / best.n], border };
  }

  // Makes the solid background (the chat background captured in a screenshot,
  // white, ...) transparent. Mutates `img`. Returns false and leaves the image
  // untouched when under 40% of the border is one flat color (photos, scenes).
  function removeBackground(img, tol) {
    const { width: W, height: H, data: d } = img;
    if (W < 3 || H < 3) return false;
    const found = borderColor(img);
    if (!found) return false;
    const { color: bg, border } = found;
    // Screenshot backgrounds are flat to within a few levels; textured photo
    // edges (curtains, sky gradients) are not, no matter how similar in hue.
    let flat = 0;
    for (const p of border) if (dist(d, p * 4, bg) <= FLAT) flat++;
    if (flat < border.length * 0.4) return false;

    const N = W * H;
    const near = new Uint8Array(N);
    for (let p = 0; p < N; p++) near[p] = dist(d, p * 4, bg) <= tol ? 1 : 0;

    // 1. Flood fill from the edges.
    const isBg = new Uint8Array(N);
    const stack = new Int32Array(N); // flood queue, reused by the passes below
    let sp = 0;
    for (const p of border) if (!isBg[p] && near[p]) { isBg[p] = 1; stack[sp++] = p; }
    grow(W, N, isBg, stack, 0, sp, (q) => near[q]);
    // Tinted backgrounds go through the pocket pass below instead.
    const tinted = Math.max(...bg) - Math.min(...bg) >= 20;
    if (!tinted) keepCutOffInside(W, H, near, isBg, stack);

    // 2. Enclosed pockets (e.g. between an arm and the head). Only for a tinted
    //    background like KakaoTalk's blue: with white/gray it would eat eyes and teeth.
    if (tinted) {
      const half = tol / 2;
      const tight = (q) => !isBg[q] && dist(d, q * 4, bg) <= half;
      const seen = new Uint8Array(N);
      for (let p = 0; p < N; p++) {
        if (seen[p] || !tight(p)) continue;
        seen[p] = 1;
        stack[0] = p;
        const n = grow(W, N, seen, stack, 0, 1, tight);
        if (n >= 16) for (let k = 0; k < n; k++) isBg[stack[k]] = 1;
      }
    }

    let removed = 0;
    for (let p = 0; p < N; p++) removed += isBg[p];
    if (removed === N) return false;

    clearRegion(img, isBg, bg, tol);
    return true;
  }

  // A subject cut off by the frame (a white body running off the bottom edge on a
  // white background) has no outline there, so the edge flood leaks into it and
  // erases its inside. Looked at with gaps closed (seeds must be more than `r`,
  // 4% of the long side, away from any subject pixel, so gaps narrower than about
  // 2r = 8% shut), the real background wraps around the subject and touches two
  // or more sides, while such an inside touches one side only. Each flooded pixel
  // goes to the closest of these areas (geodesic), so parts walled off by narrow
  // necks (face above a chest) join the area they hang off. A one-side area that
  // ends up large is the subject's inside and is kept; small ones (gap between
  // legs) stay background. Mutates `isBg`; `queue` is free N-sized scratch.
  function keepCutOffInside(W, H, near, isBg, queue) {
    const N = W * H;
    const r = Math.max(2, Math.round(Math.max(W, H) * 0.04));

    // Steps to the nearest subject pixel, capped at r + 1.
    const far = new Uint16Array(N).fill(r + 1);
    let head = 0, tail = 0;
    for (let p = 0; p < N; p++) if (!near[p]) { far[p] = 0; queue[tail++] = p; }
    while (head < tail) {
      const p = queue[head++];
      const f = far[p] + 1;
      if (f > r) continue;
      for (let n = neighbours(p, W, N), k = 0; k < n; k++) {
        const q = NB[k];
        if (far[q] > f) { far[q] = f; queue[tail++] = q; }
      }
    }

    // Components of the flooded area away from any subject pixel. Those touching
    // a side seed the growth below; the rest are left for it to claim.
    const owner = new Int32Array(N); // seed component id, 0 = unclaimed
    const seen = new Uint8Array(N);
    const open = (q) => isBg[q] && far[q] > r;
    const oneSide = [false]; // per component id
    let hasBg = false, hasInside = false;
    tail = 0;
    for (let p = 0; p < N; p++) {
      if (seen[p] || !open(p)) continue;
      const start = tail;
      seen[p] = 1;
      queue[tail++] = p;
      tail = grow(W, N, seen, queue, start, tail, open);
      let sides = 0;
      for (let i = start; i < tail; i++) sides |= sideOf(queue[i], W, H);
      const n = sideCount(sides);
      if (!n) { tail = start; continue; }
      const k = oneSide.length;
      for (let i = start; i < tail; i++) owner[queue[i]] = k;
      oneSide.push(n === 1);
      if (n >= 2) hasBg = true;
      else hasInside = true;
    }
    if (!hasBg || !hasInside) return;

    // Grow all seeds through the flooded area at the same pace.
    head = 0;
    while (head < tail) {
      const p = queue[head++];
      for (let n = neighbours(p, W, N), k = 0; k < n; k++) {
        const q = NB[k];
        if (isBg[q] && !owner[q]) { owner[q] = owner[p]; queue[tail++] = q; }
      }
    }
    // One-side areas that meet (a chest split by fur strokes) form one inside.
    const root = oneSide.map((_, k) => k);
    const find = (k) => { while (root[k] !== k) k = root[k] = root[root[k]]; return k; };
    const join = (a, b) => {
      if (a && b && a !== b && oneSide[a] && oneSide[b]) root[find(a)] = find(b);
    };
    for (let p = 0; p < N; p++) {
      if (!owner[p]) continue;
      if (p % W < W - 1) join(owner[p], owner[p + 1]);
      if (p < N - W) join(owner[p], owner[p + W]);
    }
    const size = new Int32Array(oneSide.length);
    for (let p = 0; p < N; p++) if (owner[p]) size[find(owner[p])]++;
    for (let p = 0; p < N; p++) {
      const k = owner[p];
      if (k && oneSide[k] && size[find(k)] >= N * 0.1) isBg[p] = 0;
    }
  }

  // Makes the `isBg` pixels transparent. Anti-aliased rim: pixels touching the
  // region are a blend of subject and `bg`. Estimate alpha and un-blend the
  // color so no blue/white halo shows on a different chat background.
  function clearRegion(img, isBg, bg, tol) {
    const { width: W, height: H, data: d } = img;
    const N = W * H;
    const soft = tol * 3;
    for (let p = 0; p < N; p++) {
      if (isBg[p]) continue;
      let rim = false;
      for (let n = neighbours(p, W, N), k = 0; k < n && !rim; k++) rim = isBg[NB[k]] === 1;
      if (!rim) continue;
      const i = p * 4;
      const dd = dist(d, i, bg);
      if (dd >= soft) continue;
      const a = Math.max(0.1, (dd - tol) / (soft - tol));
      for (let c = 0; c < 3; c++) {
        d[i + c] = Math.min(255, Math.max(0, Math.round((d[i + c] - (1 - a) * bg[c]) / a)));
      }
      d[i + 3] = Math.round(d[i + 3] * a);
    }
    for (let p = 0; p < N; p++) {
      if (isBg[p]) { const i = p * 4; d[i] = d[i + 1] = d[i + 2] = d[i + 3] = 0; }
    }
  }

  // Magic wand: makes the connected area around (x, y) whose color is within
  // `tol` of the clicked pixel transparent. Mutates `img`; false if nothing changed.
  function eraseAt(img, x, y, tol) {
    const { width: W, height: H, data: d } = img;
    if (x < 0 || y < 0 || x >= W || y >= H) return false;
    const seed = y * W + x;
    if (d[seed * 4 + 3] === 0) return false;
    const bg = [d[seed * 4], d[seed * 4 + 1], d[seed * 4 + 2]];
    const N = W * H;
    const isBg = new Uint8Array(N);
    const queue = new Int32Array(N);
    isBg[seed] = 1;
    queue[0] = seed;
    grow(W, N, isBg, queue, 0, 1, (q) => d[q * 4 + 3] > 0 && dist(d, q * 4, bg) <= tol);
    clearRegion(img, isBg, bg, tol);
    return true;
  }

  // Bounding box of non-transparent pixels, or null if fully transparent.
  function alphaBBox(img) {
    const { width: W, height: H, data: d } = img;
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (d[(y * W + x) * 4 + 3] === 0) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  }

  // Placement of a w×h image centered in a size×size canvas with `pad`% margin per side.
  // Aspect ratio is always preserved (never stretched). `cover` scales the image to
  // fill the padded square (center crop); the caller clips to `clip`.
  function fitBox(w, h, size, pad, cover) {
    const margin = Math.round(size * pad / 100);
    const box = Math.max(1, size - 2 * margin);
    const s = (cover ? Math.max : Math.min)(box / w, box / h);
    const dw = Math.max(1, Math.round(w * s));
    const dh = Math.max(1, Math.round(h * s));
    return {
      x: Math.floor((size - dw) / 2), y: Math.floor((size - dh) / 2), w: dw, h: dh,
      clip: { x: margin, y: margin, w: box, h: box },
    };
  }

  // Unsharp mask on RGBA pixels (in place): p += amount * (p - blur3x3), where the
  // blur is the [1 2 1]² kernel with edge pixels clamped. Alpha is left as is.
  function sharpen(d, W, H, amount) {
    const src = d.slice();
    for (let y = 0; y < H; y++) {
      const ym = (y > 0 ? y - 1 : 0) * W;
      const y0 = y * W;
      const yp = (y < H - 1 ? y + 1 : y) * W;
      for (let x = 0; x < W; x++) {
        const xm = x > 0 ? x - 1 : 0;
        const xp = x < W - 1 ? x + 1 : x;
        const i = (y0 + x) * 4;
        for (let c = 0; c < 3; c++) {
          const blur = (
            src[(ym + xm) * 4 + c] + 2 * src[(ym + x) * 4 + c] + src[(ym + xp) * 4 + c] +
            2 * src[(y0 + xm) * 4 + c] + 4 * src[i + c] + 2 * src[(y0 + xp) * 4 + c] +
            src[(yp + xm) * 4 + c] + 2 * src[(yp + x) * 4 + c] + src[(yp + xp) * 4 + c]
          ) / 16;
          d[i + c] = src[i + c] + amount * (src[i + c] - blur);
        }
      }
    }
  }

  exports.removeBackground = removeBackground;
  exports.eraseAt = eraseAt;
  exports.alphaBBox = alphaBBox;
  exports.fitBox = fitBox;
  exports.sharpen = sharpen;
})(typeof module === 'object' ? module.exports : (window.imaging = {}));
