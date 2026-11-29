/* Engo Web — offline PDF viewer + annotations + session restore + backup/restore */
'use strict';

pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.js';

const $ = s => document.querySelector(s);

/* ---------------- IndexedDB (race-safe) ---------------- */
const dbPromise = new Promise((res, rej) => {
  const r = indexedDB.open('engo-db', 3);
  r.onupgradeneeded = () => {
    const d = r.result;
    if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs', { keyPath: 'id' });
    if (!d.objectStoreNames.contains('annots')) d.createObjectStore('annots', { keyPath: 'key' });
    if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings', { keyPath: 'key' });
    if (!d.objectStoreNames.contains('chats')) d.createObjectStore('chats', { keyPath: 'key' });
    if (!d.objectStoreNames.contains('tags')) d.createObjectStore('tags', { keyPath: 'id' });
  };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function store(n, m) { return (await dbPromise).transaction(n, m).objectStore(n); }
const idbPut = async (n, v) => { const q = (await store(n, 'readwrite')).put(v); return new Promise((res, rej) => { q.onsuccess = res; q.onerror = () => rej(q.error); }); };
const idbGet = async (n, k) => { const q = (await store(n, 'readonly')).get(k); return new Promise((res, rej) => { q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); };
const idbAll = async n => { const q = (await store(n, 'readonly')).getAll(); return new Promise((res, rej) => { q.onsuccess = () => res(q.result || []); q.onerror = () => rej(q.error); }); };
const idbDel = async (n, k) => { const q = (await store(n, 'readwrite')).delete(k); return new Promise((res, rej) => { q.onsuccess = res; q.onerror = () => rej(q.error); }); };

/* ---------------- helpers ---------------- */
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
async function sha256(buf) {
  const h = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function bufToB64(buf) {
  const bytes = new Uint8Array(buf); let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return btoa(s);
}
function b64ToBuf(b64) {
  const s = atob(b64); const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes.buffer;
}
const fmtDate = ts => new Date(ts).toLocaleDateString('ar-EG', { day: 'numeric', month: 'short' });

/* ---------------- generic text prompt sheet ---------------- */
let textEditorCb = null;
function openTextEditor(title, initial, multiline, cb) {
  $('#text-editor-title').textContent = title;
  const inp = $('#text-editor-input');
  inp.value = initial || '';
  inp.rows = multiline ? 4 : 1;
  textEditorCb = cb;
  $('#text-editor').classList.remove('hidden');
  setTimeout(() => inp.focus(), 60);
}
$('#text-editor-save').onclick = () => {
  const v = $('#text-editor-input').value;
  $('#text-editor').classList.add('hidden');
  const cb = textEditorCb; textEditorCb = null;
  if (cb) cb(v);
};
$('#text-editor-cancel').onclick = () => { $('#text-editor').classList.add('hidden'); textEditorCb = null; };

/* ---------------- state ---------------- */
let pdfDoc = null;
let currentDocId = null, currentDocName = '';
let pageCount = 0;
let zoom = 1;
let fitMode = 'width';               // 'width' | 'page'
let pageRot = {};                    // page -> 0/90/180/270 (view rotation, baked on export)
let pageTheme = 'normal';            // 'normal' | 'dark' | 'sepia'
let annots = {};                     // page -> [annotation objects]
let rendered = {};
let baseScales = {};                 // page -> scale at zoom 1 (reset on mode/rotation change)
let pageEls = {};
let currentTool = 'select';
let penColor = '#40c4ff';
let penSize = 3;                     // 2 | 3 | 5 (S/M/L)
let shapeKind = 'rect';              // line | arrow | rect | ellipse
let smartPen = true;
let selected = null;                 // {p, idx}
let undoStack = [], redoStack = [];  // per opened doc

/* ---------------- home ---------------- */
async function refreshRecent() {
  let docs = (await idbAll('docs')).sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
  if (window.engoFilterDocs) docs = window.engoFilterDocs(docs);
  const ul = $('#recent');
  ul.innerHTML = '';
  $('#recent-empty').classList.toggle('hidden', docs.length > 0);
  for (const d of docs.slice(0, 40)) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="doc-icon">${window.engoIcon('file-text')}</span>
      <div class="doc-meta"><div class="doc-name"></div><div class="doc-date">${fmtDate(d.lastOpened || d.added)} <span class="doc-tags"></span></div></div>
      <button class="doc-rename" title="إعادة تسمية">${window.engoIcon('pencil')}</button>
      <button class="doc-tag" title="وسوم">${window.engoIcon('tag')}</button>
      <button class="doc-del" title="حذف">${window.engoIcon('x')}</button>`;
    li.querySelector('.doc-name').textContent = d.name;
    li.querySelector('.doc-meta').onclick = () => openDoc(d.id);
    li.querySelector('.doc-rename').onclick = e => {
      e.stopPropagation();
      openTextEditor('إعادة تسمية الملف', d.name, false, async v => {
        v = (v || '').trim();
        if (!v || v === d.name) return;
        const rec = await idbGet('docs', d.id);
        if (!rec) return;
        rec.name = v;
        await idbPut('docs', rec);
        refreshRecent();
      });
    };
    li.querySelector('.doc-tag').onclick = e => {
      e.stopPropagation();
      window.engoOpenTagPicker && window.engoOpenTagPicker(d.id);
    };
    li.querySelector('.doc-del').onclick = async e => {
      e.stopPropagation();
      await idbDel('docs', d.id);
      refreshRecent();
    };
    const tagSpan = li.querySelector('.doc-tags');
    if (window.engoTagDots) window.engoTagDots(d).then(html => { tagSpan.innerHTML = html; });
    ul.appendChild(li);
  }
}

async function pickFile(file) {
  if (!file) return;
  if (file.type && file.type.startsWith('image/')) return importImage(file);
  const buf = await file.arrayBuffer();
  const id = await sha256(buf);
  const existing = await idbGet('docs', id);
  if (existing) {
    existing.lastOpened = Date.now();
    await idbPut('docs', existing);
  } else {
    await idbPut('docs', { id, name: file.name, data: buf, added: Date.now(), lastOpened: Date.now() });
  }
  await openDoc(id);
}

/* open an image as a one-page PDF (desktop parity: PNG/JPG/WEBP/BMP/GIF) */
async function importImage(file) {
  try {
    toast('بتحويل الصورة لـ PDF…');
    const bmp = await createImageBitmap(file);
    const { jsPDF } = window.jspdf;
    const W = bmp.width, H = bmp.height;
    const maxSide = 2200;
    const k = Math.min(1, maxSide / Math.max(W, H));
    const c = document.createElement('canvas');
    c.width = Math.round(W * k); c.height = Math.round(H * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const img = c.toDataURL('image/jpeg', 0.88);
    const pdf = new jsPDF({ unit: 'pt', format: [c.width, c.height], orientation: c.width > c.height ? 'landscape' : 'portrait' });
    pdf.addImage(img, 'JPEG', 0, 0, c.width, c.height);
    const buf = pdf.output('arraybuffer');
    const name = file.name.replace(/\.[a-z0-9]+$/i, '') + '.pdf';
    const id = await engoAddPdf(name, buf);
    toast('اتفتحت كصفحة واحدة');
    await openDoc(id);
  } catch (e) {
    toast('الصورة دي مش مدعومة');
  }
}

/* ---------------- viewer ---------------- */
async function openDoc(id) {
  const rec = await idbGet('docs', id);
  if (!rec) return;
  rec.lastOpened = Date.now();
  await idbPut('docs', rec);

  currentDocId = id;
  currentDocName = rec.name;
  $('#doc-title').textContent = rec.name;
  annots = {};
  rendered = {};
  baseScales = {};
  pageEls = {};
  pageRot = {};
  selected = null;
  undoStack = []; redoStack = [];
  syncUndoButtons();

  pdfDoc = await pdfjsLib.getDocument({
    data: rec.data,
    cMapUrl: 'vendor/pdfjs/cmaps/', cMapPacked: true,
    standardFontDataUrl: 'vendor/pdfjs/standard_fonts/'
  }).promise;
  pageCount = pdfDoc.numPages;

  const session = JSON.parse(localStorage.getItem('engo-session') || '{}');
  fitMode = 'width';
  pageTheme = 'normal';
  zoom = 1;
  if (session.docId === id) {
    zoom = session.zoom || 1;
    fitMode = session.fitMode || 'width';
    pageTheme = session.pageTheme || 'normal';
    pageRot = session.pageRot || {};
  }
  applyPageTheme();
  updateFitLabel();

  const pages = $('#pages');
  pages.innerHTML = '';
  for (let p = 1; p <= pageCount; p++) {
    const wrap = document.createElement('div');
    wrap.className = 'page-wrap';
    wrap.dataset.page = p;
    const base = document.createElement('canvas');
    const annot = document.createElement('canvas');
    annot.className = 'annot-canvas passive';
    const loading = document.createElement('div');
    loading.className = 'page-loading';
    loading.textContent = 'صفحة ' + p;
    wrap.append(base, annot, loading);
    pages.appendChild(wrap);
    pageEls[p] = { wrap, base, annot };
  }

  $('#home').classList.add('hidden');
  $('#viewer').classList.remove('hidden');
  await loadAllAnnots();

  await renderPage(1);
  for (let p = 1; p <= pageCount; p++) pageObserver.observe(pageEls[p].wrap);

  if (session.docId === id) {
    const target = Math.min(session.page || 1, pageCount);
    if (target > 1) pageEls[target].wrap.scrollIntoView();
    updateIndicator(target);
    saveSession(target);
  } else {
    updateIndicator(1);
    saveSession(1);
  }
}

const pageObserver = new IntersectionObserver(entries => {
  for (const e of entries) {
    const p = +e.target.dataset.page;
    if (e.isIntersecting && !rendered[p]) renderPage(p);
  }
}, { root: $('#pages'), rootMargin: '600px 0px' });

function pageRotation(p) { return pageRot[p] || 0; }

async function fitScale(page, p) {
  const key = p;
  if (baseScales[key]) return baseScales[key];
  const v1 = page.getViewport({ scale: 1, rotation: (page.rotate + pageRotation(p)) % 360 });
  const box = $('#pages');
  const w = box.clientWidth - 20;
  let s;
  if (fitMode === 'page') s = Math.min(w / v1.width, (box.clientHeight - 24) / v1.height);
  else s = w / v1.width;
  baseScales[key] = s;
  return s;
}

async function renderPage(p) {
  if (rendered[p] === 'busy') return;
  rendered[p] = 'busy';
  try {
    const page = await pdfDoc.getPage(p);
    const fs = await fitScale(page, p);
    const vp = page.getViewport({ scale: fs * zoom, rotation: (page.rotate + pageRotation(p)) % 360 });
    const { wrap, base, annot } = pageEls[p];
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    base.width = vp.width * dpr; base.height = vp.height * dpr;
    base.style.width = vp.width + 'px'; base.style.height = vp.height + 'px';
    annot.width = vp.width * dpr; annot.height = vp.height * dpr;
    annot.style.width = vp.width + 'px'; annot.style.height = vp.height + 'px';
    const ctx = base.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const loading = wrap.querySelector('.page-loading');
    if (loading) loading.remove();
    drawAnnots(p);
    rendered[p] = true;
  } catch (e) {
    rendered[p] = false;
  }
}

/* ---------------- annotations ---------------- */
/* model (all coords normalized 0..1 of the displayed page):
   {kind:'stroke', tool:'pen'|'highlight', color, size, pts:[[x,y]..]}
   {kind:'shape', shape:'line'|'arrow'|'rect'|'ellipse', color, size, pts:[[x0,y0],[x1,y1]]}
   {kind:'text', color, fs, text, at:[x,y], box:[x,y,w,h]}
   {kind:'note', color, text, at:[x,y]}
   legacy: {tool, color, size, pts} == stroke */
async function loadAllAnnots() {
  const all = await idbAll('annots');
  for (const a of all) {
    if (a.key.startsWith(currentDocId + ':')) annots[+a.key.split(':').pop()] = a.strokes;
  }
}
async function saveAnnots(p) {
  await idbPut('annots', { key: currentDocId + ':' + p, strokes: annots[p] || [] });
}

function drawOne(ctx, s, W, H, dpr) {
  const kind = s.kind || 'stroke';
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  if (kind === 'stroke') {
    ctx.globalAlpha = s.tool === 'highlight' ? 0.35 : 1;
    ctx.lineWidth = s.size * zoom * dpr * (s.tool === 'highlight' ? 3.2 : 1);
    ctx.beginPath();
    s.pts.forEach((pt, i) => {
      const x = pt[0] * W, y = pt[1] * H;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.stroke();
    ctx.globalAlpha = 1;
  } else if (kind === 'shape') {
    ctx.lineWidth = s.size * zoom * dpr;
    const [a, b] = s.pts;
    const x0 = a[0] * W, y0 = a[1] * H, x1 = b[0] * W, y1 = b[1] * H;
    ctx.beginPath();
    if (s.shape === 'line' || s.shape === 'arrow') {
      ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
      if (s.shape === 'arrow') {
        const ang = Math.atan2(y1 - y0, x1 - x0);
        const L = 9 * dpr * Math.max(1, s.size / 3);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x1 - L * Math.cos(ang - 0.45), y1 - L * Math.sin(ang - 0.45));
        ctx.moveTo(x1, y1);
        ctx.lineTo(x1 - L * Math.cos(ang + 0.45), y1 - L * Math.sin(ang + 0.45));
        ctx.stroke();
      }
    } else if (s.shape === 'rect') {
      ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    } else if (s.shape === 'ellipse') {
      ctx.ellipse((x0 + x1) / 2, (y0 + y1) / 2, Math.abs(x1 - x0) / 2, Math.abs(y1 - y0) / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else if (kind === 'text') {
    const px = (s.fs || 0.045) * W;
    ctx.font = `600 ${px}px Cairo, system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    const lines = (s.text || '').split('\n');
    let maxW = 0;
    lines.forEach((ln, i) => {
      ctx.fillText(ln, s.at[0] * W, s.at[1] * H + i * px * 1.35);
      maxW = Math.max(maxW, ctx.measureText(ln).width);
    });
    s.box = [s.at[0], s.at[1], maxW / W, lines.length * px * 1.35 / H];
  } else if (kind === 'note') {
    const r = 0.032 * W;
    const x = s.at[0] * W, y = s.at[1] * H;
    ctx.globalAlpha = 0.92;
    ctx.beginPath();
    ctx.roundRect(x, y, r, r, r * 0.22);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(0,0,0,.55)';
    ctx.font = `700 ${r * 0.55}px system-ui`;
    ctx.textBaseline = 'middle';
    ctx.fillText('✎', x + r * 0.26, y + r * 0.55);
    s.box = [s.at[0], s.at[1], r / W, r / H];
  }
}

function drawAnnots(p) {
  const { annot } = pageEls[p];
  const rect = annot.getBoundingClientRect();
  const dpr = annot.width / (rect.width || 1) || 1;
  const ctx = annot.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, annot.width, annot.height);
  const W = annot.width, H = annot.height;
  for (const s of (annots[p] || [])) drawOne(ctx, s, W, H, dpr);
  if (selected && selected.p === p && annots[p] && annots[p][selected.idx]) {
    const s = annots[p][selected.idx];
    const b = annotBBox(s);
    if (b) {
      ctx.setLineDash([6 * dpr, 5 * dpr]);
      ctx.strokeStyle = '#4d6bff';
      ctx.lineWidth = 1.6 * dpr;
      ctx.strokeRect(b[0] * W - 5 * dpr, b[1] * H - 5 * dpr, b[2] * W + 10 * dpr, b[3] * H + 10 * dpr);
      ctx.setLineDash([]);
    }
  }
}

function annotBBox(s) {
  const kind = s.kind || 'stroke';
  if (s.box) return s.box;
  if (s.pts && s.pts.length) {
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
    for (const pt of s.pts) {
      x0 = Math.min(x0, pt[0]); y0 = Math.min(y0, pt[1]);
      x1 = Math.max(x1, pt[0]); y1 = Math.max(y1, pt[1]);
    }
    const pad = 0.012;
    return [x0 - pad, y0 - pad, (x1 - x0) + 2 * pad, (y1 - y0) + 2 * pad];
  }
  return null;
}

function hitAnnot(p, pt) {
  const list = annots[p] || [];
  for (let i = list.length - 1; i >= 0; i--) {
    const s = list[i];
    const kind = s.kind || 'stroke';
    if (kind === 'text' || kind === 'note') {
      const b = s.box || annotBBox(s);
      if (b && pt[0] >= b[0] - 0.01 && pt[0] <= b[0] + b[2] + 0.01 && pt[1] >= b[1] - 0.01 && pt[1] <= b[1] + b[3] + 0.01) return i;
    } else {
      // distance to any segment
      const pts = s.pts;
      if (!pts || pts.length < 2) continue;
      const tol = 0.02;
      for (let j = 0; j < pts.length - 1; j++) {
        if (segDist(pt, pts[j], pts[j + 1]) < tol) return i;
      }
      if (kind === 'shape' && (s.shape === 'rect' || s.shape === 'ellipse')) {
        const b = annotBBox(s);
        if (b && pt[0] >= b[0] && pt[0] <= b[0] + b[2] && pt[1] >= b[1] && pt[1] <= b[1] + b[3]) return i;
      }
    }
  }
  return -1;
}
function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const L2 = dx * dx + dy * dy || 1e-9;
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2;
  t = Math.max(0, Math.min(1, t));
  const x = a[0] + t * dx, y = a[1] + t * dy;
  return Math.hypot(p[0] - x, p[1] - y);
}

/* smart pen: recognize rough line / rect / ellipse / triangle */
function recognizeShape(pts) {
  if (pts.length < 6) return null;
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const pt of pts) { x0 = Math.min(x0, pt[0]); y0 = Math.min(y0, pt[1]); x1 = Math.max(x1, pt[0]); y1 = Math.max(y1, pt[1]); }
  const w = x1 - x0, h = y1 - y0;
  if (w < 0.04 && h < 0.04) return null;
  const total = pts.reduce((acc, pt, i) => i ? acc + Math.hypot(pt[0] - pts[i - 1][0], pt[1] - pts[i - 1][1]) : 0, 0);
  const direct = Math.hypot(pts[pts.length - 1][0] - pts[0][0], pts[pts.length - 1][1] - pts[0][1]);
  // line: path length close to straight distance
  if (total < direct * 1.12 && (w > 0.08 || h > 0.08)) return { shape: 'line', pts: [pts[0], pts[pts.length - 1]] };
  const closed = direct < Math.max(w, h) * 0.35;
  if (!closed) return null;
  // corners on bbox
  const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  let cornerHits = 0, edgeErr = 0;
  for (const pt of pts) {
    const dc = Math.min(...corners.map(c => Math.hypot(pt[0] - c[0], pt[1] - c[1])));
    if (dc < Math.max(w, h) * 0.25) cornerHits++;
    const de = Math.min(
      Math.abs(pt[0] - x0), Math.abs(pt[0] - x1), Math.abs(pt[1] - y0), Math.abs(pt[1] - y1)
    );
    edgeErr += de;
  }
  edgeErr /= pts.length;
  // ellipse: distance from center ~ constant
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const rs = pts.map(pt => Math.hypot((pt[0] - cx) / (w / 2 || 1e-9), (pt[1] - cy) / (h / 2 || 1e-9)));
  const rMean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const rVar = rs.reduce((a, b) => a + (b - rMean) ** 2, 0) / rs.length;
  if (rVar < 0.02 && Math.abs(rMean - 1) < 0.18) return { shape: 'ellipse', pts: [[x0, y0], [x1, y1]] };
  if (edgeErr < Math.max(w, h) * 0.12 && cornerHits >= pts.length * 0.25) return { shape: 'rect', pts: [[x0, y0], [x1, y1]] };
  return null;
}

/* ---------------- pointer handling on pages ---------------- */
let drawing = null;      // in-progress annotation
let dragSel = null;      // moving selected annotation
let pinch = null;        // active pinch gesture
const activePtrs = new Map();

function annotPoint(e, annot) {
  const r = annot.getBoundingClientRect();
  return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
}
function pageOfAnnot(annot) {
  return +annot.closest('.page-wrap').dataset.page;
}

function cancelDrawing() {
  if (drawing && drawing.s) {
    const list = annots[drawing.p] || [];
    const i = list.indexOf(drawing.s);
    if (i !== -1) { list.splice(i, 1); drawAnnots(drawing.p); }
  }
  drawing = null;
}

function onPagesPointerDown(e) {
  activePtrs.set(e.pointerId, [e.clientX, e.clientY]);
  if (activePtrs.size === 2) {
    cancelDrawing();
    dragSel = null;
    const pts = [...activePtrs.values()];
    pinch = {
      d0: Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]) || 1,
      zoom0: zoom
    };
    return;
  }
  const wrap = e.target.closest('.page-wrap');
  if (!wrap) return;
  const annot = wrap.querySelector('.annot-canvas');
  if (!annot) return;
  const p = +wrap.dataset.page;
  const pt = annotPoint(e, annot);

  if (currentTool === 'select') {
    const idx = hitAnnot(p, pt);
    if (idx !== -1) {
      selected = { p, idx };
      dragSel = { p, idx, start: pt, moved: false };
      annot.setPointerCapture(e.pointerId);
      drawAnnots(p);
      syncSelBar();
    } else if (selected) {
      selected = null;
      drawAnnots(selectedCleanup());
      syncSelBar();
    }
    return;
  }
  if (currentTool === 'eraser') {
    const idx = hitAnnot(p, pt);
    if (idx !== -1) {
      const s = annots[p].splice(idx, 1)[0];
      pushOp({ p, type: 'del', annot: s, idx });
      saveAnnots(p);
      drawAnnots(p);
    }
    return;
  }
  if (currentTool === 'text' || currentTool === 'note') {
    const kind = currentTool;
    openTextEditor(kind === 'text' ? 'اكتب النص' : 'اكتب الملاحظة', '', true, v => {
      v = (v || '').trim();
      if (!v) return;
      const s = kind === 'text'
        ? { kind: 'text', color: penColor, fs: 0.045, text: v, at: pt }
        : { kind: 'note', color: penColor, text: v, at: pt };
      (annots[p] = annots[p] || []).push(s);
      pushOp({ p, type: 'add', annot: s });
      saveAnnots(p);
      drawAnnots(p);
    });
    return;
  }
  // pen / highlight / shape
  e.preventDefault();
  annot.setPointerCapture(e.pointerId);
  let s;
  if (currentTool === 'shape') s = { kind: 'shape', shape: shapeKind, color: penColor, size: penSize, pts: [pt, pt] };
  else s = { kind: 'stroke', tool: currentTool, color: penColor, size: penSize, pts: [pt] };
  (annots[p] = annots[p] || []).push(s);
  drawing = { p, s };
  drawAnnots(p);
}

function selectedCleanup() {
  // redraw all pages that might show an old selection box
  const ps = Object.keys(pageEls).map(Number);
  return ps;
}

function onPagesPointerMove(e) {
  if (!activePtrs.has(e.pointerId)) return;
  activePtrs.set(e.pointerId, [e.clientX, e.clientY]);

  if (pinch && activePtrs.size >= 2) {
    e.preventDefault();
    const pts = [...activePtrs.values()];
    const d = Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]) || 1;
    const k = d / pinch.d0;
    // live preview: CSS scale around the pages container center
    $('#pages').style.transform = `scale(${k})`;
    pinch.k = k;
    return;
  }
  if (dragSel) {
    const annot = pageEls[dragSel.p].annot;
    const pt = annotPoint(e, annot);
    const dx = pt[0] - dragSel.start[0], dy = pt[1] - dragSel.start[1];
    if (!dragSel.moved && Math.hypot(dx, dy) < 0.004) return;
    dragSel.moved = true;
    const s = annots[dragSel.p][dragSel.idx];
    if (s) {
      if (s.pts) for (const q of s.pts) { q[0] += dx; q[1] += dy; }
      if (s.at) { s.at[0] += dx; s.at[1] += dy; }
      if (s.box) { s.box[0] += dx; s.box[1] += dy; }
      dragSel.start = pt;
      drawAnnots(dragSel.p);
    }
    return;
  }
  if (!drawing) return;
  e.preventDefault();
  const annot = pageEls[drawing.p].annot;
  const pt = annotPoint(e, annot);
  if (drawing.s.kind === 'shape') drawing.s.pts[1] = pt;
  else drawing.s.pts.push(pt);
  drawAnnots(drawing.p);
}

async function onPagesPointerUp(e) {
  activePtrs.delete(e.pointerId);
  if (pinch) {
    if (activePtrs.size < 2) {
      const k = pinch.k || 1;
      pinch = null;
      $('#pages').style.transform = '';
      if (Math.abs(k - 1) > 0.04) setZoom(Math.min(4, Math.max(0.5, pinch.zoom0 * k)));
    }
    return;
  }
  if (dragSel) {
    if (dragSel.moved) await saveAnnots(dragSel.p);
    dragSel = null;
    return;
  }
  if (!drawing) return;
  const { p, s } = drawing;
  drawing = null;
  if (s.kind === 'stroke' && s.pts.length < 2) {
    const list = annots[p];
    list.splice(list.indexOf(s), 1);
    drawAnnots(p);
    return;
  }
  if (smartPen && s.kind === 'stroke' && s.tool === 'pen') {
    const rec = recognizeShape(s.pts);
    if (rec) {
      s.kind = 'shape'; s.shape = rec.shape; s.pts = rec.pts;
      toast('اتعرفت على شكل: ' + ({ line: 'خط', rect: 'مستطيل', ellipse: 'دائرة' }[rec.shape] || rec.shape), 1400);
    }
  }
  pushOp({ p, type: 'add', annot: s });
  await saveAnnots(p);
  drawAnnots(p);
}

const pagesEl = $('#pages');
pagesEl.addEventListener('pointerdown', onPagesPointerDown);
pagesEl.addEventListener('pointermove', onPagesPointerMove);
pagesEl.addEventListener('pointerup', onPagesPointerUp);
pagesEl.addEventListener('pointercancel', onPagesPointerUp);

/* ---------------- undo / redo ---------------- */
function pushOp(op) {
  undoStack.push(op);
  redoStack = [];
  syncUndoButtons();
}
function syncUndoButtons() {
  const u = $('#btn-undo'), r = $('#btn-redo');
  if (u) u.classList.toggle('dim', !undoStack.length);
  if (r) r.classList.toggle('dim', !redoStack.length);
}
async function doUndo() {
  const op = undoStack.pop();
  if (!op) return;
  redoStack.push(op);
  const list = annots[op.p] || [];
  if (op.type === 'add') {
    const i = list.indexOf(op.annot);
    if (i !== -1) list.splice(i, 1);
  } else if (op.type === 'del') {
    list.splice(Math.min(op.idx, list.length), 0, op.annot);
  } else if (op.type === 'clear') {
    annots[op.p] = op.prev;
  }
  await saveAnnots(op.p);
  drawAnnots(op.p);
  syncUndoButtons();
}
async function doRedo() {
  const op = redoStack.pop();
  if (!op) return;
  undoStack.push(op);
  const list = annots[op.p] || [];
  if (op.type === 'add') {
    list.push(op.annot);
  } else if (op.type === 'del') {
    const i = list.indexOf(op.annot);
    if (i !== -1) list.splice(i, 1);
  } else if (op.type === 'clear') {
    annots[op.p] = [];
  }
  await saveAnnots(op.p);
  drawAnnots(op.p);
  syncUndoButtons();
}

/* selection floating bar */
function syncSelBar() {
  const bar = $('#sel-bar');
  if (!selected) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
}
$('#sel-edit').onclick = () => {
  if (!selected) return;
  const s = (annots[selected.p] || [])[selected.idx];
  if (!s) return;
  if ((s.kind || 'stroke') === 'text' || s.kind === 'note') {
    openTextEditor('تعديل النص', s.text, true, async v => {
      s.text = (v || '').trim();
      delete s.box;
      await saveAnnots(selected.p);
      drawAnnots(selected.p);
    });
  } else toast('التحرير متاح للنصوص والملاحظات');
};
$('#sel-del').onclick = async () => {
  if (!selected) return;
  const list = annots[selected.p] || [];
  const s = list.splice(selected.idx, 1)[0];
  if (s) pushOp({ p: selected.p, type: 'del', annot: s, idx: selected.idx });
  await saveAnnots(selected.p);
  drawAnnots(selected.p);
  selected = null;
  syncSelBar();
};

/* ---------------- tools ---------------- */
function setTool(t) {
  currentTool = t;
  document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  for (const p in pageEls) {
    const annot = pageEls[p].annot;
    annot.classList.toggle('passive', t === 'select');
  }
  if (t !== 'select' && selected) { selected = null; syncSelBar(); for (const p in pageEls) drawAnnots(+p); }
  closePopovers();
}
document.querySelectorAll('.tool-btn').forEach(b => b.onclick = () => setTool(b.dataset.tool));
document.querySelectorAll('.color-btn').forEach(b => b.onclick = () => {
  penColor = b.dataset.color;
  document.querySelectorAll('.color-btn').forEach(x => x.classList.toggle('active', x === b));
});

/* small popovers (shapes, sizes) */
function closePopovers() {
  $('#shape-pop').classList.add('hidden');
  $('#size-pop').classList.add('hidden');
}
function togglePop(id, anchorBtn) {
  const pop = $(id);
  const wasHidden = pop.classList.contains('hidden');
  closePopovers();
  if (wasHidden) pop.classList.remove('hidden');
}
$('#btn-shape-tool').onclick = e => {
  e.stopPropagation();
  togglePop('#shape-pop', e.currentTarget);
};
document.querySelectorAll('#shape-pop button').forEach(b => b.onclick = () => {
  shapeKind = b.dataset.shape;
  const icv = b.querySelector('svg');
  $('#btn-shape-tool').innerHTML = '<i class="ic">' + (icv ? icv.outerHTML : window.engoIcon('shapes')) + '</i>';
  closePopovers();
  setTool('shape');
});
$('#btn-size-tool').onclick = e => {
  e.stopPropagation();
  togglePop('#size-pop', e.currentTarget);
};
document.querySelectorAll('#size-pop button').forEach(b => b.onclick = () => {
  penSize = +b.dataset.size;
  $('#btn-size-tool').textContent = b.dataset.size === '2' ? 'S' : b.dataset.size === '5' ? 'L' : 'M';
  document.querySelectorAll('#size-pop button').forEach(x => x.classList.toggle('active', x === b));
  closePopovers();
});
document.addEventListener('pointerdown', e => {
  if (!e.target.closest('.pop') && !e.target.closest('#btn-shape-tool') && !e.target.closest('#btn-size-tool')) closePopovers();
});

$('#btn-undo').onclick = doUndo;
$('#btn-redo').onclick = doRedo;
$('#btn-clear-page').onclick = async () => {
  const p = currentPageNum();
  if (!(annots[p] || []).length) return;
  pushOp({ p, type: 'clear', prev: annots[p] });
  annots[p] = [];
  await saveAnnots(p);
  drawAnnots(p);
};

/* ---------------- session ---------------- */
function saveSession(page) {
  localStorage.setItem('engo-session', JSON.stringify({
    docId: currentDocId, page, zoom, fitMode, pageTheme, pageRot
  }));
}
function currentPageNum() {
  return +($('#page-indicator').textContent.split('/')[0].trim()) || 1;
}
function updateIndicator(p) {
  $('#page-indicator').textContent = p + ' / ' + pageCount;
}
let scrollTick = false;
$('#pages').addEventListener('scroll', () => {
  if (scrollTick) return;
  scrollTick = true;
  requestAnimationFrame(() => {
    scrollTick = false;
    const mid = $('#pages').scrollTop + $('#pages').clientHeight / 2;
    let best = 1, bestD = Infinity;
    for (let p = 1; p <= pageCount; p++) {
      const el = pageEls[p] && pageEls[p].wrap;
      if (!el) continue;
      const c = el.offsetTop + el.offsetHeight / 2;
      const d = Math.abs(c - mid);
      if (d < bestD) { bestD = d; best = p; }
    }
    updateIndicator(best);
    saveSession(best);
  });
}, { passive: true });

/* ---------------- zoom / fit / rotate / theme ---------------- */
async function setZoom(z) {
  zoom = Math.min(4, Math.max(0.5, z));
  rendered = {};
  for (let p = 1; p <= pageCount; p++) {
    const r = pageEls[p].wrap.getBoundingClientRect();
    if (r.bottom > -800 && r.top < window.innerHeight + 800) renderPage(p);
  }
  saveSession(currentPageNum());
}
const rezoom = d => setZoom(zoom + d);

function updateFitLabel() {
  $('#menu-fit').innerHTML = '<i class="ic">' + window.engoIcon('maximize') + '</i> ' + (fitMode === 'width' ? 'ملاءمة الصفحة للشاشة' : 'ملاءمة العرض');
}
async function applyFit() {
  baseScales = {};
  rendered = {};
  for (let p = 1; p <= pageCount; p++) {
    const r = pageEls[p].wrap.getBoundingClientRect();
    if (r.bottom > -800 && r.top < window.innerHeight + 800) renderPage(p);
  }
  saveSession(currentPageNum());
}
async function rotatePage(p, all) {
  const ps = all ? Array.from({ length: pageCount }, (_, i) => i + 1) : [p];
  for (const q of ps) pageRot[q] = ((pageRot[q] || 0) + 90) % 360;
  baseScales = {};
  rendered = {};
  for (let q = 1; q <= pageCount; q++) {
    const r = pageEls[q].wrap.getBoundingClientRect();
    if (ps.includes(q) || (r.bottom > -800 && r.top < window.innerHeight + 800)) renderPage(q);
  }
  saveSession(currentPageNum());
}
function applyPageTheme() {
  const f = pageTheme === 'dark' ? 'invert(0.93) hue-rotate(180deg)' :
            pageTheme === 'sepia' ? 'sepia(0.45) brightness(0.96)' : '';
  document.querySelectorAll('.page-wrap canvas:first-child').forEach(c => { c.style.filter = f; });
}

/* ---------------- overflow menu ---------------- */
$('#btn-menu').onclick = e => {
  e.stopPropagation();
  $('#viewer-menu').classList.toggle('hidden');
};
document.addEventListener('pointerdown', e => {
  if (!e.target.closest('#viewer-menu') && !e.target.closest('#btn-menu')) $('#viewer-menu').classList.add('hidden');
});
$('#menu-fit').onclick = () => {
  fitMode = fitMode === 'width' ? 'page' : 'width';
  updateFitLabel();
  $('#viewer-menu').classList.add('hidden');
  applyFit();
};
$('#menu-rotate').onclick = () => { $('#viewer-menu').classList.add('hidden'); rotatePage(currentPageNum(), false); };
$('#menu-rotate-all').onclick = () => { $('#viewer-menu').classList.add('hidden'); rotatePage(currentPageNum(), true); };
$('#menu-theme').onclick = () => {
  pageTheme = pageTheme === 'normal' ? 'dark' : pageTheme === 'dark' ? 'sepia' : 'normal';
  applyPageTheme();
  $('#viewer-menu').classList.add('hidden');
  toast('سمة الصفحة: ' + ({ normal: 'عادية', dark: 'داكنة', sepia: 'سيبيا' }[pageTheme]), 1500);
  saveSession(currentPageNum());
};
$('#menu-present').onclick = async () => {
  $('#viewer-menu').classList.add('hidden');
  document.body.classList.add('present');
  try { await document.documentElement.requestFullscreen(); } catch (e) {}
};
$('#menu-fullscreen').onclick = async () => {
  $('#viewer-menu').classList.add('hidden');
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch (e) {}
};
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) document.body.classList.remove('present');
});
$('#present-exit').onclick = async () => {
  document.body.classList.remove('present');
  try { if (document.fullscreenElement) await document.exitFullscreen(); } catch (e) {}
};
$('#menu-export').onclick = () => { $('#viewer-menu').classList.add('hidden'); exportPdf(); };

/* ---------------- export PDF with annotations ---------------- */
async function exportPdf() {
  if (!pdfDoc) return;
  toast('بيجهز الملف…', 60000);
  try {
    const { jsPDF } = window.jspdf;
    let out = null;
    for (let p = 1; p <= pageCount; p++) {
      const page = await pdfDoc.getPage(p);
      const rot = (page.rotate + pageRotation(p)) % 360;
      const vp = page.getViewport({ scale: 1.6, rotation: rot });
      const c = document.createElement('canvas');
      c.width = vp.width; c.height = vp.height;
      const ctx = c.getContext('2d');
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      for (const s of (annots[p] || [])) drawOne(ctx, s, c.width, c.height, (c.width / (vp.width)));
      const img = c.toDataURL('image/jpeg', 0.86);
      if (!out) out = new jsPDF({ unit: 'pt', format: [vp.width, vp.height] });
      else out.addPage([vp.width, vp.height], vp.width > vp.height ? 'landscape' : 'portrait');
      out.addImage(img, 'JPEG', 0, 0, vp.width, vp.height);
    }
    const blob = out.output('blob');
    const name = currentDocName.replace(/\.pdf$/i, '') + '_edited.pdf';
    const file = new File([blob], name, { type: 'application/pdf' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); toast('اختار مكان الحفظ'); return; }
      catch (e) { if (e.name === 'AbortError') { toast('اتلغى'); return; } }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    toast('اتنزّل الملف');
  } catch (e) {
    toast('حصل خطأ في التصدير');
  }
}

/* ---------------- page thumbnails ---------------- */
let thumbsBuilt = false;
$('#btn-thumbs').onclick = async () => {
  $('#thumbs-sheet').classList.remove('hidden');
  if (thumbsBuilt) return;
  thumbsBuilt = true;
  const list = $('#thumbs-list');
  for (let p = 1; p <= pageCount; p++) {
    const d = document.createElement('div');
    d.className = 'thumb-item';
    d.innerHTML = `<div class="thumb-ph">ص ${p}</div><span class="thumb-num">${p}</span>`;
    d.onclick = () => {
      $('#thumbs-sheet').classList.add('hidden');
      window.engoScrollToPage(p);
    };
    list.appendChild(d);
  }
  for (let p = 1; p <= pageCount; p++) {
    try {
      const page = await pdfDoc.getPage(p);
      const v1 = page.getViewport({ scale: 1, rotation: (page.rotate + pageRotation(p)) % 360 });
      const vp = page.getViewport({ scale: 96 / v1.width, rotation: (page.rotate + pageRotation(p)) % 360 });
      const c = document.createElement('canvas');
      c.width = vp.width; c.height = vp.height;
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      const item = list.children[p - 1];
      const ph = item.querySelector('.thumb-ph');
      ph.textContent = '';
      ph.appendChild(c);
    } catch (e) {}
  }
};
$('#thumbs-close').onclick = () => $('#thumbs-sheet').classList.add('hidden');

/* ---------------- nav ---------------- */
$('#btn-prev').onclick = () => window.engoScrollToPage(currentPageNum() - 1);
$('#btn-next').onclick = () => window.engoScrollToPage(currentPageNum() + 1);
$('#page-indicator').onclick = () => {
  const ind = $('#page-indicator'), inp = $('#page-jump');
  ind.classList.add('hidden');
  inp.classList.remove('hidden');
  inp.value = currentPageNum();
  inp.focus(); inp.select();
};
const jumpDone = () => {
  const inp = $('#page-jump');
  const n = parseInt(inp.value, 10);
  inp.classList.add('hidden');
  $('#page-indicator').classList.remove('hidden');
  if (n >= 1 && n <= pageCount) window.engoScrollToPage(n);
};
$('#page-jump').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); jumpDone(); } });
$('#page-jump').addEventListener('blur', jumpDone);

/* ---------------- backup / restore ---------------- */
$('#btn-backup').onclick = async () => {
  const docs = await idbAll('docs');
  const annotsAll = await idbAll('annots');
  if (!docs.length) { toast('مفيش حاجة للنسخ لسه'); return; }
  const out = {
    app: 'engo-web', version: 2, at: Date.now(),
    docs: await Promise.all(docs.map(async d => ({
      id: d.id, name: d.name, added: d.added, lastOpened: d.lastOpened, tags: d.tags || [],
      data: bufToB64(d.data instanceof ArrayBuffer ? d.data : await d.data.arrayBuffer())
    }))),
    annots: annotsAll,
    tags: await idbAll('tags'),
    chats: await idbAll('chats')
  };
  const blob = new Blob([JSON.stringify(out)], { type: 'application/json' });
  const fname = 'engo-backup-' + new Date().toISOString().slice(0, 10) + '.json';
  const file = new File([blob], fname, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); toast('احفظ النسخة في Files'); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fname;
  a.click();
  toast('اتحفظت النسخة');
};

$('#btn-restore').onclick = () => $('#restore-input').click();
$('#restore-input').onchange = async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'engo-web' || !Array.isArray(data.docs)) throw 0;
    for (const d of data.docs) {
      await idbPut('docs', { id: d.id, name: d.name, added: d.added, lastOpened: d.lastOpened, tags: d.tags || [], data: b64ToBuf(d.data) });
    }
    for (const a of (data.annots || [])) await idbPut('annots', a);
    for (const t of (data.tags || [])) await idbPut('tags', t);
    for (const c of (data.chats || [])) await idbPut('chats', c);
    if (window.engoRenderTagFilter) window.engoRenderTagFilter();
    await refreshRecent();
    toast('اترجعت النسخة — ملفاتك وتعليقاتك موجودة');
  } catch {
    toast('الملف ده مش نسخة Engo');
  }
};

/* ---------------- home tabbar ---------------- */
document.querySelectorAll('#home-tabbar .tab').forEach(t => t.onclick = () => {
  const tab = t.dataset.tab;
  if (tab === 'scanner') { $('#btn-scanner').click(); return; }
  document.querySelectorAll('#home-tabbar .tab').forEach(x => x.classList.toggle('on', x === t));
  $('#page-library').classList.toggle('hidden', tab !== 'library');
  $('#page-backup').classList.toggle('hidden', tab !== 'backup');
});
$('#btn-home-account').onclick = () => toast('تسجيل الدخول بالحساب جاي في التحديث الجاي');

/* ---------------- appearance: theme + accent ---------------- */
function applyAppearance() {
  const t = localStorage.getItem('engo-theme') || 'dark';
  const a = localStorage.getItem('engo-accent') || 'indigo';
  document.body.dataset.theme = t;
  document.body.dataset.accent = a;
  document.querySelectorAll('[data-theme-val]').forEach(b => b.classList.toggle('active', b.dataset.themeVal === t));
  document.querySelectorAll('[data-accent-val]').forEach(b => b.classList.toggle('active', b.dataset.accentVal === a));
}
document.querySelectorAll('[data-theme-val]').forEach(b => b.onclick = () => { localStorage.setItem('engo-theme', b.dataset.themeVal); applyAppearance(); });
document.querySelectorAll('[data-accent-val]').forEach(b => b.onclick = () => { localStorage.setItem('engo-accent', b.dataset.accentVal); applyAppearance(); });
applyAppearance();
$('#btn-home-settings').onclick = () => $('#settings-sheet').classList.remove('hidden');
document.querySelectorAll('[data-lang-val]').forEach(b => b.onclick = () => window.engoI18n.setLang(b.dataset.langVal));

/* ---------------- merge PDFs (desktop parity: pdf_merge) ---------------- */
$('#btn-merge').onclick = () => $('#merge-input').click();
$('#merge-input').onchange = async e => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length < 2) { toast('اختار ملفين PDF أو أكتر'); return; }
  try {
    toast('بدمج الملفات…');
    const out = await PDFLib.PDFDocument.create();
    for (const f of files) {
      const src = await PDFLib.PDFDocument.load(await f.arrayBuffer(), { ignoreEncryption: true });
      const pages = await out.copyPages(src, src.getPageIndices());
      pages.forEach(pg => out.addPage(pg));
    }
    const bytes = await out.save();
    const merged = new File([bytes], 'دمج-' + files[0].name, { type: 'application/pdf' });
    await pickFile(merged);
    toast('الدمج خلص ✓');
  } catch (err) {
    console.error(err);
    toast('فشل الدمج: ' + ((err && err.message) || err));
  }
};

/* ---------------- events ---------------- */
$('#btn-open').onclick = () => $('#file-input').click();
$('#file-input').onchange = e => { pickFile(e.target.files[0]); e.target.value = ''; };
$('#btn-back').onclick = () => {
  $('#viewer').classList.add('hidden');
  $('#home').classList.remove('hidden');
  localStorage.removeItem('engo-session');
  refreshRecent();
};
$('#btn-zoom-in').onclick = () => rezoom(0.25);
$('#btn-zoom-out').onclick = () => rezoom(-0.25);

/* ---------------- scanner bridge ---------------- */
async function engoAddPdf(name, buf) {
  const id = await sha256(buf);
  await idbPut('docs', { id, name, data: buf, added: Date.now(), lastOpened: Date.now() });
  return id;
}
window.engoAddPdf = engoAddPdf;
window.engoOpenDoc = id => openDoc(id);
window.engoToast = toast;
window.engoRefreshRecent = () => refreshRecent();

/* ---------------- AI bridge ---------------- */
window.engoIdbGet = idbGet;
window.engoIdbPut = idbPut;
window.engoIdbAll = idbAll;
window.engoPageCount = () => pageCount;
window.engoScrollToPage = p => {
  p = Math.min(Math.max(1, p), pageCount);
  if (pageEls[p]) {
    pageEls[p].wrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (!rendered[p]) renderPage(p);
    updateIndicator(p);
    saveSession(p);
  }
};
window.engoCurrentDoc = () => currentDocId ? { id: currentDocId, name: currentDocName } : null;
window.engoPageText = async p => {
  if (!pdfDoc) return '';
  const page = await pdfDoc.getPage(Math.min(p, pageCount));
  const tc = await page.getTextContent();
  let out = '', lastY = null;
  for (const it of tc.items) {
    const y = it.transform ? it.transform[5] : null;
    if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) out += '\n';
    out += it.str + ' ';
    lastY = y;
  }
  return out;
};
window.engoPageImage = async p => {
  if (!pdfDoc) return null;
  const page = await pdfDoc.getPage(Math.min(p, pageCount));
  const vp = page.getViewport({ scale: 1.3, rotation: (page.rotate + pageRotation(p)) % 360 });
  const c = document.createElement('canvas');
  c.width = vp.width; c.height = vp.height;
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  return c.toDataURL('image/jpeg', 0.8).split(',')[1];
};

/* ---------------- boot ---------------- */
(async () => {
  if ('serviceWorker' in navigator) {
    try { await navigator.serviceWorker.register('sw.js'); } catch (e) {}
  }
  await dbPromise;
  await refreshRecent();

  // iOS install hint (only in a browser tab, not installed)
  const isIOS = /iphone|ipad/i.test(navigator.userAgent);
  if (isIOS && !navigator.standalone) $('#install-hint').classList.remove('hidden');

  // auto-resume last session
  const session = JSON.parse(localStorage.getItem('engo-session') || '{}');
  if (session.docId && (await idbGet('docs', session.docId))) {
    openDoc(session.docId).catch(() => {});
  }
})();
