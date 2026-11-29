/* Engo Web — scanner (v2): camera -> 4-corner perspective fix -> filters -> PDF */
'use strict';

const Scanner = (() => {
  const S = {
    stream: null,
    photo: null,        // ImageData of captured photo
    photoW: 0, photoH: 0,
    corners: null,      // [{x,y} x4] normalized 0..1: TL, TR, BR, BL
    pages: [],          // final JPEG dataURLs
    filter: 'enhanced'
  };

  const $id = id => document.getElementById(id);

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

  function warp() {
    const { photo, photoW, photoH, corners } = S;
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

  /* ---------- filters ---------- */
  function applyFilter(canvas, mode) {
    if (mode === 'original') return canvas;
    const ctx = canvas.getContext('2d');
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = img.data, n = d.length;
    if (mode === 'bw') {
      // luminance + Otsu threshold
      const hist = new Array(256).fill(0);
      const lum = new Uint8Array(n / 4);
      for (let i = 0, j = 0; i < n; i += 4, j++) {
        lum[j] = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
        hist[lum[j]]++;
      }
      let sum = 0, total = n / 4;
      for (let t = 0; t < 256; t++) sum += t * hist[t];
      let sumB = 0, wB = 0, best = 0, thr = 128;
      for (let t = 0; t < 256; t++) {
        wB += hist[t]; if (!wB) continue;
        const wF = total - wB; if (!wF) break;
        sumB += t * hist[t];
        const mB = sumB / wB, mF = (sum - sumB) / wF;
        const v = wB * wF * (mB - mF) * (mB - mF);
        if (v > best) { best = v; thr = t; }
      }
      thr = Math.min(200, Math.max(90, thr + 18)); // bias to whiter page
      for (let i = 0, j = 0; i < n; i += 4, j++) {
        const v = lum[j] > thr ? 255 : 0;
        d[i] = d[i + 1] = d[i + 2] = v;
      }
    } else if (mode === 'enhanced') {
      // white balance from bright pixels, saturation boost, highlight lift
      let rS = 0, gS = 0, bS = 0, cnt = 0;
      for (let i = 0; i < n; i += 4) {
        const l = d[i] * .299 + d[i + 1] * .587 + d[i + 2] * .114;
        if (l > 150) { rS += d[i]; gS += d[i + 1]; bS += d[i + 2]; cnt++; }
      }
      const avg = cnt ? (rS + gS + bS) / (3 * cnt) : 200;
      const kr = cnt ? avg / (rS / cnt) : 1, kg = cnt ? avg / (gS / cnt) : 1, kb = cnt ? avg / (bS / cnt) : 1;
      const clamp = v => v > 255 ? 255 : v < 0 ? 0 : v;
      for (let i = 0; i < n; i += 4) {
        let r = d[i] * kr, g = d[i + 1] * kg, b = d[i + 2] * kb;
        const l = (r * .299 + g * .587 + b * .114);
        r = l + (r - l) * 1.28; g = l + (g - l) * 1.28; b = l + (b - l) * 1.28;
        const lift = v => v + (255 - v) * 0.12 * (v / 255); // whiter page
        d[i] = clamp(lift(r)); d[i + 1] = clamp(lift(g)); d[i + 2] = clamp(lift(b));
      }
    }
    ctx.putImageData(img, 0, 0);
    return canvas;
  }

  /* ---------- screens ---------- */
  function show(id) {
    ['scan-camera', 'scan-crop', 'scan-filter'].forEach(s => $id(s).classList.toggle('hidden', s !== id));
  }

  async function startCamera() {
    try {
      S.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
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

  function capture(srcCanvas) {
    let c = srcCanvas;
    if (!c) {
      const v = $id('scan-video');
      if (!v.videoWidth) { window.engoToast('الكاميرا لسه بتجهز'); return; }
      c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
    }
    S.photoW = c.width; S.photoH = c.height;
    S.photo = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    // default corners: 8% inset
    S.corners = [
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
    const src = applyFilter(cloneCanvas(warped), S.filter);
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
    const final = applyFilter(cloneCanvas(warped), S.filter);
    S.pages.push(final.toDataURL('image/jpeg', 0.88));
    renderThumbs();
    show('scan-camera');
    if (!S.stream) startCamera();
  }

  function renderThumbs() {
    const strip = $id('scan-thumbs');
    strip.innerHTML = '';
    S.pages.forEach((p, i) => {
      const d = document.createElement('div');
      d.className = 'thumb';
      d.innerHTML = `<img src="${p}"><button data-i="${i}">✕</button>`;
      d.querySelector('button').onclick = () => { S.pages.splice(i, 1); renderThumbs(); };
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
      const img = await loadImg(p);
      const w = 595, h = Math.round(595 * img.height / img.width);
      if (!doc) doc = new jsPDF({ unit: 'pt', format: [w, h] });
      else doc.addPage([w, h]);
      doc.addImage(p, 'JPEG', 0, 0, w, h);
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
    document.querySelectorAll('.filter-btn').forEach(b => b.onclick = () => {
      S.filter = b.dataset.filter;
      document.querySelectorAll('.filter-btn').forEach(x => x.classList.toggle('active', x === b));
      previewFilter();
    });
    $id('btn-scan-done').onclick = savePdf;
    bindHandles();
  }

  return { init };
})();

window.addEventListener('DOMContentLoaded', Scanner.init);
