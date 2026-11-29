/* Engo Web v1 — offline PDF viewer + annotations + session restore + backup/restore */
'use strict';

pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.js';

const $ = s => document.querySelector(s);

/* ---------------- IndexedDB ---------------- */
let db;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('engo-db', 3);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('annots')) d.createObjectStore('annots', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('chats')) d.createObjectStore('chats', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('tags')) d.createObjectStore('tags', { keyPath: 'id' });
    };
    r.onsuccess = () => { db = r.result; res(); };
    r.onerror = () => rej(r.error);
  });
}
const store = (n, m) => db.transaction(n, m).objectStore(n);
const idbPut = (n, v) => new Promise((res, rej) => { const q = store(n, 'readwrite').put(v); q.onsuccess = res; q.onerror = () => rej(q.error); });
const idbGet = (n, k) => new Promise((res, rej) => { const q = store(n, 'readonly').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
const idbAll = n => new Promise((res, rej) => { const q = store(n, 'readonly').getAll(); q.onsuccess = () => res(q.result || []); q.onerror = () => rej(q.error); });
const idbDel = (n, k) => new Promise((res, rej) => { const q = store(n, 'readwrite').delete(k); q.onsuccess = res; q.onerror = () => rej(q.error); });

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

/* ---------------- state ---------------- */
let pdfDoc = null;
let currentDocId = null, currentDocName = '';
let pageCount = 0;
let zoom = 1;
let annots = {};          // page -> [strokes]
let rendered = {};        // page -> true
let baseScales = {};      // page -> scale at zoom 1
let currentTool = 'select';
let penColor = '#ff5252';
let pageEls = {};         // page -> {wrap, base, annot}

/* ---------------- home ---------------- */
async function refreshRecent() {
  let docs = (await idbAll('docs')).sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
  if (window.engoFilterDocs) docs = window.engoFilterDocs(docs);
  const ul = $('#recent');
  ul.innerHTML = '';
  $('#recent-empty').classList.toggle('hidden', docs.length > 0);
  for (const d of docs) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="doc-icon">📄</span>
      <div class="doc-meta"><div class="doc-name"></div><div class="doc-date">${fmtDate(d.lastOpened || d.added)} <span class="doc-tags"></span></div></div>
      <button class="doc-tag" title="وسوم">🏷</button>
      <button class="doc-del" title="حذف">✕</button>`;
    li.querySelector('.doc-name').textContent = d.name;
    li.querySelector('.doc-meta').onclick = () => openDoc(d.id);
    li.querySelector('.doc-tag').onclick = e => {
      e.stopPropagation();
      window.engoOpenTagPicker && window.engoOpenTagPicker(d.id);
    };
    li.querySelector('.doc-del').onclick = async e => {
      e.stopPropagation();
      await idbDel('docs', d.id);
      for (let p = 1; p <= (d.pageCount || 500); p++) await idbDel('annots', d.id + ':' + p);
      refreshRecent();
      toast('اتحذف الملف');
    };
    ul.appendChild(li);
    if (window.engoTagDots) {
      window.engoTagDots(d).then(html => { li.querySelector('.doc-tags').innerHTML = html; });
    }
  }
}

async function pickFile(file) {
  if (!file) return;
  if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) { toast('اختار ملف PDF'); return; }
  const buf = await file.arrayBuffer();
  const id = await sha256(buf);
  const existing = await idbGet('docs', id);
  if (!existing) {
    await idbPut('docs', { id, name: file.name, data: buf, added: Date.now(), lastOpened: Date.now() });
  } else {
    existing.lastOpened = Date.now();
    await idbPut('docs', existing);
  }
  await openDoc(id);
}

/* ---------------- viewer ---------------- */
async function openDoc(id) {
  const rec = await idbGet('docs', id);
  if (!rec) { toast('الملف مش موجود'); return; }
  rec.lastOpened = Date.now();
  await idbPut('docs', rec);

  currentDocId = id;
  currentDocName = rec.name;
  $('#doc-title').textContent = rec.name;
  annots = {};
  rendered = {};
  baseScales = {};
  pageEls = {};

  pdfDoc = await pdfjsLib.getDocument({
    data: rec.data,
    cMapUrl: 'vendor/pdfjs/cmaps/', cMapPacked: true,
    standardFontDataUrl: 'vendor/pdfjs/standard_fonts/'
  }).promise;
  pageCount = pdfDoc.numPages;

  const session = JSON.parse(localStorage.getItem('engo-session') || '{}');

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

  // render first page immediately, then observe the rest
  await renderPage(1);
  observer.observe($('#pages'));
  for (let p = 1; p <= pageCount; p++) pageObserver.observe(pageEls[p].wrap);

  // restore session
  if (session.docId === id) {
    zoom = session.zoom || 1;
    const target = Math.min(session.page || 1, pageCount);
    if (target > 1) pageEls[target].wrap.scrollIntoView();
    updateIndicator(target);
  } else {
    zoom = 1;
    updateIndicator(1);
  }
  saveSession(session.docId === id ? (session.page || 1) : 1);
}

const pageObserver = new IntersectionObserver(entries => {
  for (const e of entries) {
    const p = +e.target.dataset.page;
    if (e.isIntersecting && !rendered[p]) renderPage(p);
  }
}, { root: $('#pages'), rootMargin: '600px 0px' });

const observer = new IntersectionObserver(() => {});

async function fitScale(page) {
  if (baseScales[page.num]) return baseScales[page.num];
  const v1 = page.getViewport({ scale: 1 });
  const w = $('#pages').clientWidth - 20;
  baseScales[page.num] = w / v1.width;
  return baseScales[page.num];
}

async function renderPage(p) {
  if (rendered[p] === 'busy') return;
  rendered[p] = 'busy';
  try {
    const page = await pdfDoc.getPage(p);
    const fs = await fitScale(page);
    const vp = page.getViewport({ scale: fs * zoom });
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
async function loadAllAnnots() {
  const all = await idbAll('annots');
  for (const a of all) {
    if (a.key.startsWith(currentDocId + ':')) annots[+a.key.split(':').pop()] = a.strokes;
  }
}
async function saveAnnots(p) {
  await idbPut('annots', { key: currentDocId + ':' + p, strokes: annots[p] || [] });
}
function drawAnnots(p) {
  const { annot } = pageEls[p];
  const dpr = annot.width / annot.getBoundingClientRect().width || 1;
  const ctx = annot.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, annot.width, annot.height);
  const W = annot.width, H = annot.height;
  for (const s of (annots[p] || [])) {
    ctx.beginPath();
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.size * zoom * dpr;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (s.tool === 'highlight') { ctx.globalAlpha = 0.35; ctx.lineWidth *= 3.2; }
    else ctx.globalAlpha = 1;
    s.pts.forEach((pt, i) => {
      const x = pt[0] * W, y = pt[1] * H;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

let drawing = null;
function annotPoint(e, annot) {
  const r = annot.getBoundingClientRect();
  return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
}
function bindAnnotCanvas(p) {
  const { annot } = pageEls[p];
  if (annot._bound) return;
  annot._bound = true;
  annot.addEventListener('pointerdown', e => {
    if (currentTool === 'select') return;
    e.preventDefault();
    annot.setPointerCapture(e.pointerId);
    drawing = { tool: currentTool, color: currentTool === 'pen' ? penColor : penColor, size: 3, pts: [annotPoint(e, annot)] };
    (annots[p] = annots[p] || []).push(drawing);
    drawAnnots(p);
  });
  annot.addEventListener('pointermove', e => {
    if (!drawing) return;
    e.preventDefault();
    drawing.pts.push(annotPoint(e, annot));
    drawAnnots(p);
  });
  const end = () => {
    if (!drawing) return;
    drawing = null;
    saveAnnots(p);
  };
  annot.addEventListener('pointerup', end);
  annot.addEventListener('pointercancel', end);
}

function setTool(t) {
  currentTool = t;
  document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  for (const p in pageEls) {
    const annot = pageEls[p].annot;
    annot.classList.toggle('passive', t === 'select');
    if (t !== 'select') bindAnnotCanvas(+p);
  }
}

/* ---------------- session ---------------- */
function saveSession(page) {
  localStorage.setItem('engo-session', JSON.stringify({ docId: currentDocId, page, zoom }));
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

/* ---------------- zoom ---------------- */
async function rezoom(d) {
  zoom = Math.min(4, Math.max(0.5, zoom + d));
  rendered = {};
  for (let p = 1; p <= pageCount; p++) {
    const r = pageEls[p].wrap.getBoundingClientRect();
    if (r.bottom > -800 && r.top < window.innerHeight + 800) renderPage(p);
  }
  const cur = +($('#page-indicator').textContent.split('/')[0].trim()) || 1;
  saveSession(cur);
}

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
$('#btn-undo').onclick = async () => {
  const p = +($('#page-indicator').textContent.split('/')[0].trim()) || 1;
  if (annots[p] && annots[p].length) {
    annots[p].pop();
    await saveAnnots(p);
    drawAnnots(p);
  }
};
$('#btn-clear-page').onclick = async () => {
  const p = +($('#page-indicator').textContent.split('/')[0].trim()) || 1;
  annots[p] = [];
  await saveAnnots(p);
  drawAnnots(p);
};
document.querySelectorAll('.tool-btn').forEach(b => b.onclick = () => setTool(b.dataset.tool));
document.querySelectorAll('.color-btn').forEach(b => b.onclick = () => {
  penColor = b.dataset.color;
  document.querySelectorAll('.color-btn').forEach(x => x.classList.toggle('active', x === b));
});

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
  const vp = page.getViewport({ scale: 1.3 });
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
  await openDB();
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
