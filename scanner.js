/* Engo Web — scanner (v2): camera -> 4-corner perspective fix -> filters -> PDF */
'use strict';

const Scanner = (() => {
  const S = {
    stream: null,
    photo: null,        // ImageData of captured photo
    photoW: 0, photoH: 0,
    corners: null,      // [{x,y} x4] normalized 0..1: TL, TR, BR, BL
    pages: [],          // [{orig, corners, st, final}] - originals kept for re-crop
    st: { mode: 'enhanced', bright: 0, contrast: 0, sharp: false, denoise: false, deshadow: false, rot: 0, skew: 0 },
    mode: 'multi',      // 'multi' | 'single'
    photoUrl: null,
    editingIdx: null
  };

  const $id = id => document.getElementById(id);

  /* ---------- lightweight document detection (no OpenCV, keeps the app light) ----------
     downscale -> luminance -> Otsu split -> largest bright component -> extreme-point corners */
  function detectQuad() {
    const sw = 320, sh = Math.max(1, Math.round(S.photoH * sw / S.photoW));
    const tmp = document.createElement('canvas'); tmp.width = S.photoW; tmp.height = S.photoH;
    tmp.getContext('2d').putImageData(S.photo, 0, 0);
    const cv = document.createElement('canvas'); cv.width = sw; cv.height = sh;
    const cx = cv.getContext('2d');
    cx.drawImage(tmp, 0, 0, sw, sh);
    const d = cx.getImageData(0, 0, sw, sh).data;
    const n = sw * sh;
    const lum = new Uint8Array(n);
    for (let i = 0; i < n; i++) lum[i] = (d[i*4] * 2 + d[i*4+1] * 3 + d[i*4+2]) / 6 | 0;
    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) hist[lum[i]]++;
    let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0, wB = 0, maxVar = 0, thr = 127;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = n - wB; if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const v = wB * wF * (mB - mF) * (mB - mF);
      if (v > maxVar) { maxVar = v; thr = t; }
    }
    const mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) mask[i] = lum[i] > thr ? 1 : 0;
    const label = new Int32Array(n).fill(-1);
    const stack = [];
    let best = 0, bestComp = -1, comp = 0;
    for (let i = 0; i < n; i++) {
      if (!mask[i] || label[i] >= 0) continue;
      let size = 0; stack.length = 0; stack.push(i); label[i] = comp;
      while (stack.length) {
        const p = stack.pop(); size++;
        const x = p % sw, y = (p / sw) | 0;
        if (x > 0 && mask[p-1] && label[p-1] < 0) { label[p-1] = comp; stack.push(p-1); }
        if (x < sw-1 && mask[p+1] && label[p+1] < 0) { label[p+1] = comp; stack.push(p+1); }
        if (y > 0 && mask[p-sw] && label[p-sw] < 0) { label[p-sw] = comp; stack.push(p-sw); }
        if (y < sh-1 && mask[p+sw] && label[p+sw] < 0) { label[p+sw] = comp; stack.push(p+sw); }
      }
      if (size > best) { best = size; bestComp = comp; }
      comp++;
    }
    if (best < n * 0.08 || best > n * 0.97) return null;   // no plausible document
    let tl, tr, br, bl, sMin = Infinity, sMax = -Infinity, dMin = Infinity, dMax = -Infinity;
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      if (label[y*sw+x] !== bestComp) continue;
      const s = x + y, q = x - y;
      if (s < sMin) { sMin = s; tl = { x, y }; }
      if (s > sMax) { sMax = s; br = { x, y }; }
      if (q < dMin) { dMin = q; bl = { x, y }; }
      if (q > dMax) { dMax = q; tr = { x, y }; }
    }
    if (!tl || !tr || !br || !bl) return null;
    // expand 1% outward so the cut is not inside the paper edge
    const norm = p => ({ x: Math.min(1, Math.max(0, p.x / (sw - 1))), y: Math.min(1, Math.max(0, p.y / (sh - 1))) });
    const pad = 0.01;
    const out = [norm(tl), norm(tr), norm(br), norm(bl)];
    out[0].x -= pad; out[0].y -= pad;
    out[1].x += pad; out[1].y -= pad;
    out[2].x += pad; out[2].y += pad;
    out[3].x -= pad; out[3].y += pad;
    for (const p of out) { p.x = Math.min(1, Math.max(0, p.x)); p.y = Math.min(1, Math.max(0, p.y)); }
    return out;
  }

  /* ---------- homography (dst rect -> src quad) ---------- */
  function solve8(A, b) {
    // Gaussian elimination, A is 8x8 (array of arrays), b length 8
    const n = 8;
    for (let i = 0; i < n; i++) {
      let max = i;
      for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[max][i])) max = r;
      [A[i], A[max]] = [A[max], A[i]];
      [b[i], b[max]] = [b[max], b[i]];
      for (let r = i + 1; r < n; r++) {
        const f = A[r][i] / A[i][i];
        for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
        b[r] -= f * b[i];
      }
    }
    const x = new Array(n).fill(0);
    for (let i = n - 1; i >= 0; i--) {
      let s = b[i];
      for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c];
      x[i] = s / A[i][i];
    }
    return x;
  }
  function homography(src, dst) {
    // src, dst: [{x,y} x4]. Returns h such that dst ~ H * src
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const { x, y } = src[i], { x: X, y: Y } = dst[i];
      A.push([x, y, 1, 0, 0, 0, -X * x, -X * y]); b.push(X);
      A.push([0, 0, 0, x, y, 1, -Y * x, -Y * y]); b.push(Y);
    }
    const h = solve8(A, b);
    return (x, y) => {
      const w = h[6] * x + h[7] * y + 1;
      return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
    };
  }

  function warp(photo, photoW, photoH, corners) {
    photo = photo || S.photo; photoW = photoW || S.photoW; photoH = photoH || S.photoH; corners = corners || S.corners;
    const pts = corners.map(c => ({ x: c.x * photoW, y: c.y * photoH }));
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    let wOut = Math.round((dist(pts[0], pts[1]) + dist(pts[3], pts[2])) / 2);
    let hOut = Math.round((dist(pts[0], pts[3]) + dist(pts[1], pts[2])) / 2);
    const scale = Math.min(1, 1400 / wOut);
    wOut = Math.round(wOut * scale); hOut = Math.round(hOut * scale);

    const dstRect = [{ x: 0, y: 0 }, { x: wOut - 1, y: 0 }, { x: wOut - 1, y: hOut - 1 }, { x: 0, y: hOut - 1 }];
    const map = homography(dstRect, pts); // dst px -> src px

    const out = new ImageData(wOut, hOut);
    const sd = photo.data, od = out.data;
    for (let y = 0; y < hOut; y++) {
      for (let x = 0; x < wOut; x++) {
        const [sx, sy] = map(x, y);
        const x0 = Math.max(0, Math.min(photoW - 2, Math.floor(sx)));
        const y0 = Math.max(0, Math.min(photoH - 2, Math.floor(sy)));
        const fx = Math.min(1, Math.max(0, sx - x0)), fy = Math.min(1, Math.max(0, sy - y0));
        const di = (y * wOut + x) * 4;
        for (let ch = 0; ch < 3; ch++) {
          const i00 = (y0 * photoW + x0) * 4 + ch, i10 = i00 + 4;
          const i01 = i00 + photoW * 4, i11 = i01 + 4;
          const top = sd[i00] * (1 - fx) + sd[i10] * fx;
          const bot = sd[i01] * (1 - fx) + sd[i11] * fx;
          od[di + ch] = top * (1 - fy) + bot * fy;
        }
        od[di + 3] = 255;
      }
    }
    const c = document.createElement('canvas');
    c.width = wOut; c.height = hOut;
    c.getContext('2d').putImageData(out, 0, 0);
    return c;
  }

  /* ---------- filters (CamScanner-style pipeline, all local canvas ops) ---------- */
  const clamp8 = v => v > 255 ? 255 : v < 0 ? 0 : v;

  function luminanceArr(d, n) {
    const lum = new Uint8Array(n / 4);
    for (let i = 0, j = 0; i < n; i += 4, j++)
      lum[j] = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    return lum;
  }
  function otsu(lum) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < lum.length; i++) hist[lum[i]]++;
    let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0, wB = 0, best = 0, thr = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = lum.length - wB; if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const v = wB * wF * (mB - mF) * (mB - mF);
      if (v > best) { best = v; thr = t; }
    }
    return thr;
  }
  // fast separable box blur (radius r) on a single-channel array
  function boxBlur(src, w, h, r) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    const win = 2 * r + 1;
    for (let y = 0; y < h; y++) {
      let acc = 0;
      for (let x = -r; x <= r; x++) acc += src[y * w + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        tmp[y * w + x] = acc / win;
        const xa = Math.min(w - 1, x + r + 1), xs = Math.max(0, x - r);
        acc += src[y * w + xa] - src[y * w + xs];
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = acc / win;
        const ya = Math.min(h - 1, y + r + 1), ys = Math.max(0, y - r);
        acc += tmp[ya * w + x] - tmp[ys * w + x];
      }
    }
    return out;
  }
  // shadow removal: flatten illumination by dividing by a heavily blurred luminance background
  function fxDeshadow(d, w, h) {
    const lum = luminanceArr(d, w * h * 4);
    const bg = boxBlur(boxBlur(lum, w, h, Math.max(8, w / 24 | 0)), w, h, Math.max(8, w / 24 | 0));
    for (let i = 0, j = 0; j < lum.length; i += 4, j++) {
      const g = Math.max(45, bg[j]);
      const k = 235 / g;
      d[i] = clamp8(d[i] * k); d[i + 1] = clamp8(d[i + 1] * k); d[i + 2] = clamp8(d[i + 2] * k);
    }
  }
  function fxGray(d, n) {
    for (let i = 0; i < n; i += 4) {
      const l = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
      d[i] = d[i + 1] = d[i + 2] = l;
    }
  }
  function fxWhiteBalanceSat(d, n, sat, liftAmt) {
    let rS = 0, gS = 0, bS = 0, cnt = 0;
    for (let i = 0; i < n; i += 4) {
      const l = d[i] * .299 + d[i + 1] * .587 + d[i + 2] * .114;
      if (l > 150) { rS += d[i]; gS += d[i + 1]; bS += d[i + 2]; cnt++; }
    }
    const avg = cnt ? (rS + gS + bS) / (3 * cnt) : 200;
    const kr = cnt ? avg / (rS / cnt) : 1, kg = cnt ? avg / (gS / cnt) : 1, kb = cnt ? avg / (bS / cnt) : 1;
    for (let i = 0; i < n; i += 4) {
      let r = d[i] * kr, g = d[i + 1] * kg, b = d[i + 2] * kb;
      const l = (r * .299 + g * .587 + b * .114);
      r = l + (r - l) * sat; g = l + (g - l) * sat; b = l + (b - l) * sat;
      const lift = v => v + (255 - v) * liftAmt * (v / 255);
      d[i] = clamp8(lift(r)); d[i + 1] = clamp8(lift(g)); d[i + 2] = clamp8(lift(b));
    }
  }
  function fxBWAdaptive(d, w, h) {
    const lum = luminanceArr(d, w * h * 4);
    const mean = boxBlur(lum, w, h, Math.max(6, w / 40 | 0));
    for (let i = 0, j = 0; j < lum.length; i += 4, j++) {
      const v = lum[j] > mean[j] * 0.88 ? 255 : 0;
      d[i] = d[i + 1] = d[i + 2] = v;
    }
  }
  // global-threshold B&W (CamScanner "B&W 2"): single Otsu threshold for the whole page
  function fxBWGlobal(d, w, h) {
    const lum = luminanceArr(d, w * h * 4);
    const thr = otsu(lum);
    for (let i = 0, j = 0; j < lum.length; i += 4, j++) {
      const v = lum[j] > thr ? 255 : 0;
      d[i] = d[i + 1] = d[i + 2] = v;
    }
  }
  function fxLighten(d, n) {
    for (let i = 0; i < n; i += 4) {
      d[i] = clamp8(d[i] + (255 - d[i]) * 0.35);
      d[i + 1] = clamp8(d[i + 1] + (255 - d[i + 1]) * 0.35);
      d[i + 2] = clamp8(d[i + 2] + (255 - d[i + 2]) * 0.35);
    }
  }
  function fxBrightContrast(d, n, bright, contrast) {
    if (!bright && !contrast) return;
    const cf = (259 * (contrast * 2.55 + 255)) / (255 * (259 - contrast * 2.55));
    const b = bright * 2.2;
    for (let i = 0; i < n; i += 4) {
      d[i] = clamp8(cf * (d[i] - 128) + 128 + b);
      d[i + 1] = clamp8(cf * (d[i + 1] - 128) + 128 + b);
      d[i + 2] = clamp8(cf * (d[i + 2] - 128) + 128 + b);
    }
  }
  function fxDenoise(canvas) {
    const ctx = canvas.getContext('2d');
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = img.data, w = canvas.width, h = canvas.height;
    const src = new Uint8ClampedArray(d);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        d[i + c] = (src[i + c] * 4 + src[i - 4 + c] + src[i + 4 + c] + src[i - w * 4 + c] + src[i + w * 4 + c]) / 8;
      }
    }
    ctx.putImageData(img, 0, 0);
  }
  function fxSharpen(canvas) {
    const ctx = canvas.getContext('2d');
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = img.data, w = canvas.width, h = canvas.height;
    const src = new Uint8ClampedArray(d);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        d[i + c] = clamp8(src[i + c] * 5 - src[i - 4 + c] - src[i + 4 + c] - src[i - w * 4 + c] - src[i + w * 4 + c]);
      }
    }
    ctx.putImageData(img, 0, 0);
  }
  function fxRotate(canvas, deg) {
    if (!deg) return canvas;
    const rad = deg * Math.PI / 180;
    const swap = Math.abs(deg) % 180 === 90;
    const out = document.createElement('canvas');
    out.width = swap ? canvas.height : canvas.width;
    out.height = swap ? canvas.width : canvas.height;
    const x = out.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, out.width, out.height);
    x.translate(out.width / 2, out.height / 2);
    x.rotate(rad);
    x.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    return out;
  }
  // auto deskew: maximize row-projection variance of dark pixels over small angles
  function estimateSkew(canvas) {
    const sw = 280, sh = Math.max(1, Math.round(canvas.height * sw / canvas.width));
    const cv = document.createElement('canvas'); cv.width = sw; cv.height = sh;
    const x = cv.getContext('2d'); x.drawImage(canvas, 0, 0, sw, sh);
    const d = x.getImageData(0, 0, sw, sh).data;
    const lum = luminanceArr(d, sw * sh * 4);
    const thr = otsu(lum);
    const dark = [];
    for (let y = 0; y < sh; y++) for (let xx = 0; xx < sw; xx++)
      if (lum[y * sw + xx] < thr) dark.push(xx, y);
    if (dark.length < 200) return 0;
    let bestA = 0, bestV = -1;
    const proj = new Float32Array(sh * 2);
    for (let a = -6; a <= 6; a += 0.5) {
      const rad = a * Math.PI / 180, cos = Math.cos(rad), sin = Math.sin(rad);
      proj.fill(0);
      for (let i = 0; i < dark.length; i += 2) {
        const yr = Math.round(dark[i] * sin + dark[i + 1] * cos);
        if (yr >= 0 && yr < proj.length) proj[yr]++;
      }
      let m = 0, c = 0;
      for (let i = 0; i < proj.length; i++) { m += proj[i]; if (proj[i]) c++; }
      m /= Math.max(1, c);
      let v = 0;
      for (let i = 0; i < proj.length; i++) if (proj[i]) v += (proj[i] - m) * (proj[i] - m);
      if (v > bestV) { bestV = v; bestA = a; }
    }
    return -bestA;
  }

  // full non-destructive pipeline: always from the warped original
  function procCanvas(warpedSrc, st, maxDim) {
    let c = cloneCanvas(warpedSrc);
    if (maxDim && Math.max(c.width, c.height) > maxDim) {
      const k = maxDim / Math.max(c.width, c.height);
      const t = document.createElement('canvas');
      t.width = Math.round(c.width * k); t.height = Math.round(c.height * k);
      t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
      c = t;
    }
    if (st.skew) c = fxRotate(c, st.skew);
    if (st.rot) c = fxRotate(c, st.rot);
    const ctx = c.getContext('2d');
    const img = ctx.getImageData(0, 0, c.width, c.height);
    const d = img.data, n = d.length;
    if (st.deshadow) fxDeshadow(d, c.width, c.height);
    if (st.mode === 'gray') fxGray(d, n);
    else if (st.mode === 'bw') fxBWAdaptive(d, c.width, c.height);
    else if (st.mode === 'bw2') fxBWGlobal(d, c.width, c.height);
    else if (st.mode === 'enhanced') fxWhiteBalanceSat(d, n, 1.28, 0.12);
    else if (st.mode === 'magic') fxWhiteBalanceSat(d, n, 1.55, 0.16);
    else if (st.mode === 'lighten') fxLighten(d, n);
    fxBrightContrast(d, n, st.bright || 0, st.contrast || 0);
    ctx.putImageData(img, 0, 0);
    if (st.denoise) fxDenoise(c);
    if (st.sharp) fxSharpen(c);
    if (st.mode === 'magic') fxSharpen(c);
    return c;
  }

  /* ---------- screens ---------- */
  function show(id) {
    ['scan-camera', 'scan-crop', 'scan-filter'].forEach(s => $id(s).classList.toggle('hidden', s !== id));
  }

  async function startCamera() {
    try {
      S.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 2560 }, height: { ideal: 1440 },
          resizeMode: { ideal: 'crop-and-scale' }
        },
        audio: false
      });
      const track = S.stream.getVideoTracks()[0];
      if (track) {
        try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (e) {}
      }
      const v = $id('scan-video');
      v.srcObject = S.stream;
      await v.play();
      $id('scan-cam-fallback').classList.add('hidden');
    } catch (e) {
      $id('scan-cam-fallback').classList.remove('hidden');
    }
  }
  function stopCamera() {
    if (S.stream) { S.stream.getTracks().forEach(t => t.stop()); S.stream = null; }
  }

  function open() {
    S.pages = [];
    renderThumbs();
    document.getElementById('home').classList.add('hidden');
    document.getElementById('scanner').classList.remove('hidden');
    show('scan-camera');
    startCamera();
  }
  function close() {
    stopCamera();
    document.getElementById('scanner').classList.add('hidden');
    document.getElementById('home').classList.remove('hidden');
    window.engoRefreshRecent && window.engoRefreshRecent();
  }

  async function capture(srcCanvas) {
    let c = srcCanvas;
    if (!c) {
      const track = S.stream && S.stream.getVideoTracks()[0];
      if (track && 'ImageCapture' in window) {
        try {
          const bmp = await new ImageCapture(track).takePhoto();
          c = document.createElement('canvas');
          c.width = bmp.width; c.height = bmp.height;
          c.getContext('2d').drawImage(bmp, 0, 0);
        } catch (e) { c = null; }
      }
      if (!c) {
        const v = $id('scan-video');
        if (!v.videoWidth) { window.engoToast('الكاميرا لسه بتجهز'); return; }
        c = document.createElement('canvas');
        c.width = v.videoWidth; c.height = v.videoHeight;
        c.getContext('2d').drawImage(v, 0, 0);
      }
    }
    // cap the stored original at 1920px so re-crop stays fast and memory light
    const cap = Math.min(1, 1920 / Math.max(c.width, c.height));
    if (cap < 1) {
      const t = document.createElement('canvas');
      t.width = Math.round(c.width * cap); t.height = Math.round(c.height * cap);
      t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
      c = t;
    }
    S.photoW = c.width; S.photoH = c.height;
    S.photo = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    S.photoUrl = c.toDataURL('image/jpeg', 0.92);
    S.editingIdx = null;
    // smart init: tight quad from detection, fallback to an inset rect
    S.corners = detectQuad() || [
      { x: .08, y: .08 }, { x: .92, y: .08 },
      { x: .92, y: .92 }, { x: .08, y: .92 }
    ];
    drawCrop();
    show('scan-crop');
  }

  /* ---------- crop screen ---------- */
  function drawCrop() {
    const c = $id('crop-canvas');
    const maxW = document.getElementById('scanner').clientWidth - 24;
    const scale = Math.min(1, maxW / S.photoW);
    const tmp = document.createElement('canvas');
    tmp.width = S.photoW; tmp.height = S.photoH;
    tmp.getContext('2d').putImageData(S.photo, 0, 0);
    c.width = S.photoW * scale; c.height = S.photoH * scale;
    c.getContext('2d').drawImage(tmp, 0, 0, c.width, c.height);
    positionHandles();
  }
  function positionHandles() {
    const c = $id('crop-canvas');
    S.corners.forEach((cnr, i) => {
      const h = $id('corner-' + i);
      h.style.left = (c.offsetLeft + cnr.x * c.width - 16) + 'px';
      h.style.top = (c.offsetTop + cnr.y * c.height - 16) + 'px';
    });
    drawQuad();
  }
  function drawQuad() {
    const ov = $id('crop-overlay');
    const c = $id('crop-canvas');
    ov.width = c.width; ov.height = c.height;
    const ctx = ov.getContext('2d');
    ctx.clearRect(0, 0, ov.width, ov.height);
    ctx.beginPath();
    S.corners.forEach((p, i) => {
      const x = p.x * ov.width, y = p.y * ov.height;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.closePath();
    ctx.fillStyle = 'rgba(77,107,255,.18)';
    ctx.fill();
    ctx.strokeStyle = '#4d6bff'; ctx.lineWidth = 2;
    ctx.stroke();
  }
  function bindHandles() {
    for (let i = 0; i < 4; i++) {
      const h = $id('corner-' + i);
      h.addEventListener('pointerdown', e => {
        e.preventDefault();
        h.setPointerCapture(e.pointerId);
        const move = ev => {
          const r = $id('crop-canvas').getBoundingClientRect();
          if (!r.width) return;
          S.corners[i] = {
            x: Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)),
            y: Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height))
          };
          positionHandles();
        };
        const up = () => {
          h.removeEventListener('pointermove', move);
          h.removeEventListener('pointerup', up);
          h.removeEventListener('pointercancel', up);
        };
        h.addEventListener('pointermove', move);
        h.addEventListener('pointerup', up);
        h.addEventListener('pointercancel', up);
      });
    }
  }

  /* ---------- filter screen ---------- */
  let warped = null;
  function prepareFilter() {
    window.engoToast('جاري تصحيح الصفحة...', 1200);
    setTimeout(() => {
      warped = warp();
      previewFilter();
      show('scan-filter');
    }, 30);
  }
  function previewFilter() {
    const src = procCanvas(warped, S.st, 700);   // preview at reduced size, full-res on save
    const c = $id('filter-canvas');
    const maxW = document.getElementById('scanner').clientWidth - 24;
    const scale = Math.min(1, maxW / src.width);
    c.width = src.width * scale; c.height = src.height * scale;
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  }
  function cloneCanvas(c) {
    const t = document.createElement('canvas');
    t.width = c.width; t.height = c.height;
    t.getContext('2d').drawImage(c, 0, 0);
    return t;
  }

  function addPage() {
    const final = procCanvas(warped, S.st, 0).toDataURL('image/jpeg', 0.88);
    const rec = { orig: S.photoUrl, corners: S.corners.map(p => ({ ...p })), st: { ...S.st }, final };
    if (S.editingIdx != null) { S.pages[S.editingIdx] = rec; S.editingIdx = null; }
    else S.pages.push(rec);
    renderThumbs();
    if (S.mode === 'single') { savePdf(); return; }
    show('scan-camera');
    if (!S.stream) startCamera();
  }

  /* re-open a saved page's ORIGINAL for re-crop / re-filter (non-destructive) */
  async function reCrop(i) {
    const p = S.pages[i];
    if (!p || !p.orig) return;
    const img = await loadImg(p.orig);
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    S.photoW = c.width; S.photoH = c.height;
    S.photo = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    S.photoUrl = p.orig;
    S.corners = p.corners.map(q => ({ ...q }));
    S.st = p.st ? { ...p.st } : { mode: 'enhanced', bright: 0, contrast: 0, sharp: false, denoise: false, deshadow: false, rot: 0, skew: 0 };
    S.editingIdx = i;
    syncFilterUI();
    drawCrop();
    show('scan-crop');
  }

  /* apply the current filter settings to every saved page (non-destructive) */
  async function applyAll() {
    if (!S.pages.length) { window.engoToast('مفيش صفحات محفوظة لسه'); return; }
    window.engoToast('جاري التطبيق على كل الصفحات...');
    await new Promise(r => setTimeout(r, 30));
    for (let i = 0; i < S.pages.length; i++) {
      const p = S.pages[i];
      const img = await loadImg(p.orig);
      const pc = document.createElement('canvas');
      pc.width = img.naturalWidth; pc.height = img.naturalHeight;
      const px = pc.getContext('2d');
      px.drawImage(img, 0, 0);
      const w2 = warp(px.getImageData(0, 0, pc.width, pc.height), pc.width, pc.height, p.corners);
      p.st = { ...S.st };
      p.final = procCanvas(w2, p.st, 0).toDataURL('image/jpeg', 0.88);
    }
    renderThumbs();
    window.engoToast('اتطبق على كل الصفحات');
  }

  function syncFilterUI() {
    document.querySelectorAll('#filter-modes [data-filter]').forEach(x =>
      x.classList.toggle('active', x.dataset.filter === S.st.mode));
    $id('flt-bright').value = S.st.bright;
    $id('flt-contrast').value = S.st.contrast;
    $id('flt-sharp').classList.toggle('active', S.st.sharp);
    $id('flt-denoise').classList.toggle('active', S.st.denoise);
    $id('flt-deshadow').classList.toggle('active', S.st.deshadow);
  }

  function renderThumbs() {
    const strip = $id('scan-thumbs');
    strip.innerHTML = '';
    S.pages.forEach((p, i) => {
      const d = document.createElement('div');
      d.className = 'thumb';
      d.innerHTML = `<img src="${p.final}"><button data-i="${i}">✕</button>`;
      d.querySelector('button').onclick = () => { S.pages.splice(i, 1); renderThumbs(); };
      d.querySelector('img').onclick = () => reCrop(i);
      strip.appendChild(d);
    });
    $id('scan-count').textContent = S.pages.length ? S.pages.length + ' صفحة' : '';
  }

  /* ---------- save ---------- */
  async function savePdf() {
    if (!S.pages.length) { window.engoToast('صوّر صفحة واحدة على الأقل'); return; }
    window.engoToast('جاري تجميع الـ PDF...');
    await new Promise(r => setTimeout(r, 30));
    const { jsPDF } = window.jspdf;
    let doc = null;
    for (const p of S.pages) {
      const img = await loadImg(p.final);
      const w = 595, h = Math.round(595 * img.height / img.width);
      if (!doc) doc = new jsPDF({ unit: 'pt', format: [w, h] });
      else doc.addPage([w, h]);
      doc.addImage(p.final, 'JPEG', 0, 0, w, h);
    }
    const buf = doc.output('arraybuffer');
    const name = 'سكان ' + new Date().toLocaleDateString('ar-EG', { day: 'numeric', month: 'short' }) + ' ' +
                 new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }) + '.pdf';
    const id = await window.engoAddPdf(name, buf);
    close();
    window.engoToast('اتحفظ — بيفتح دلوقتي');
    window.engoOpenDoc(id);
  }
  function loadImg(src) {
    return new Promise(res => { const i = new Image(); i.onload = () => res(i); i.src = src; });
  }

  /* ---------- wire up ---------- */
  function init() {
    $id('btn-scanner').onclick = open;
    $id('scan-close').onclick = close;
    $id('scan-close2').onclick = close;
    $id('scan-close3').onclick = close;
    $id('btn-capture').onclick = () => capture(null);
    $id('scan-file').onchange = async e => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      const img = await loadImg(URL.createObjectURL(f));
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      capture(c);
    };
    $id('btn-crop-ok').onclick = prepareFilter;
    $id('btn-crop-retake').onclick = () => { show('scan-camera'); if (!S.stream) startCamera(); };
    $id('btn-add-page').onclick = addPage;
    $id('scan-mode').onclick = () => {
      S.mode = S.mode === 'multi' ? 'single' : 'multi';
      $id('scan-mode').textContent = S.mode === 'multi' ? 'متعدد الصفحات' : 'صفحة واحدة';
    };
    document.querySelectorAll('#filter-modes [data-filter]').forEach(b => b.onclick = () => {
      S.st.mode = b.dataset.filter;
      document.querySelectorAll('#filter-modes [data-filter]').forEach(x => x.classList.toggle('active', x === b));
      previewFilter();
    });
    $id('flt-bright').oninput = e => { S.st.bright = +e.target.value; previewFilter(); };
    $id('flt-contrast').oninput = e => { S.st.contrast = +e.target.value; previewFilter(); };
    $id('flt-sharp').onclick = () => { S.st.sharp = !S.st.sharp; $id('flt-sharp').classList.toggle('active', S.st.sharp); previewFilter(); };
    $id('flt-denoise').onclick = () => { S.st.denoise = !S.st.denoise; $id('flt-denoise').classList.toggle('active', S.st.denoise); previewFilter(); };
    $id('flt-deshadow').onclick = () => { S.st.deshadow = !S.st.deshadow; $id('flt-deshadow').classList.toggle('active', S.st.deshadow); previewFilter(); };
    $id('flt-rotate').onclick = () => { S.st.rot = (S.st.rot + 90) % 360; previewFilter(); };
    $id('flt-deskew').onclick = () => {
      const a = estimateSkew(warped);
      S.st.skew = Math.abs(a) < 0.4 ? 0 : a;
      window.engoToast(S.st.skew ? 'اتقومت بزاوية ' + Math.abs(a).toFixed(1) + '°' : 'الصفحة مستقيمة أصلًا');
      previewFilter();
    };
    $id('btn-filter-recrop').onclick = () => { drawCrop(); show('scan-crop'); };
    $id('btn-filter-retake').onclick = () => { show('scan-camera'); if (!S.stream) startCamera(); };
    $id('btn-crop-full').onclick = () => {
      S.corners = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
      drawCrop();
    };
    $id('btn-apply-all').onclick = applyAll;
    $id('btn-scan-done').onclick = savePdf;
    bindHandles();
  }

  return { init };
})();

window.addEventListener('DOMContentLoaded', Scanner.init);
