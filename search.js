/* Engo Web — search inside document + tags library (v4) */
'use strict';

const EngoSearch = (() => {
  const $id = id => document.getElementById(id);

  /* ---------- Arabic-aware normalization ---------- */
  function normalize(s) {
    return (s || '')
      .toLowerCase()
      .replace(/[ً-ٰٟ]/g, '')   // harakat + shadda + superscript alef
      .replace(/[أإآٱ]/g, 'ا')
      .replace(/ى/g, 'ي')
      .replace(/ة/g, 'ه')
      .replace(/ؤ/g, 'و')
      .replace(/ئ/g, 'ي');
  }

  const textCache = {}; // docId -> {page -> normalized text, raw}
  async function pageText(docId, p) {
    textCache[docId] = textCache[docId] || {};
    if (!textCache[docId][p]) {
      const raw = await window.engoPageText(p);
      textCache[docId][p] = { raw, norm: normalize(raw) };
    }
    return textCache[docId][p];
  }

  function snippet(raw, normIdx, qlen) {
    // map normalized index back roughly: normalized and raw differ; use raw substring near index
    const start = Math.max(0, normIdx - 40);
    const end = Math.min(raw.length, normIdx + qlen + 40);
    return (start > 0 ? '…' : '') + raw.slice(start, end).trim() + (end < raw.length ? '…' : '');
  }

  /* ---------- search sheet ---------- */
  let searching = false;
  let mode = 'text'; // 'text' | 'ai'

  const AI_SYS = 'You are a document search assistant. You receive one scanned page image and a query. ' +
    'If the page contains anything matching the query (text, handwriting, equations, diagrams), ' +
    'answer ONLY compact JSON like {"match":true,"note":"سبب قصير بالعربي"}. Otherwise answer {"match":false}.';

  function parseAiAnswer(s) {
    const m = (s || '').match(/\{[\s\S]*\}/);
    if (!m) return { match: false };
    try { return JSON.parse(m[0]); } catch (e) { return { match: false }; }
  }

  async function runAiSearch(q) {
    const box = $id('search-results');
    const pages = window.engoPageCount();
    const hits = [];
    for (let p = 1; p <= pages; p++) {
      box.innerHTML = `<div class="chat-empty">الـ AI بيفحص صفحة ${p} من ${pages}… (${hits.length} نتيجة)</div>`;
      try {
        const img = await window.engoPageImage(p);
        const ans = await window.engoAI.call('gemini',
          `الصفحة ${p}. الاستعلام: ${q}`, img, AI_SYS);
        const j = parseAiAnswer(ans);
        if (j.match) hits.push({ page: p, snippet: j.note || 'موجود في الصفحة دي' });
      } catch (e) {
        searching = false;
        box.innerHTML = `<div class="chat-empty">${(e && e.message) || 'خطأ في الـ AI'}</div>`;
        return;
      }
    }
    renderHits(hits, 'الـ AI لقى');
  }

  function renderHits(hits, verb) {
    const box = $id('search-results');
    box.innerHTML = '';
    if (!hits.length) {
      box.innerHTML = '<div class="chat-empty">مفيش نتايج — جرب كلمة تانية</div>';
      return;
    }
    const head = document.createElement('div');
    head.className = 'search-count';
    head.textContent = verb + ' ' + hits.length + ' نتيجة';
    box.appendChild(head);
    for (const h of hits) {
      const d = document.createElement('div');
      d.className = 'search-hit';
      d.innerHTML = `<span class="hit-page">ص ${h.page}</span><span class="hit-text"></span>`;
      d.querySelector('.hit-text').textContent = h.snippet;
      d.onclick = () => {
        window.engoScrollToPage(h.page);
        $id('search-sheet').classList.add('hidden');
      };
      box.appendChild(d);
    }
  }

  async function runSearch() {
    const q = $id('search-input').value.trim();
    const box = $id('search-results');
    if (!q || searching) return;
    const doc = window.engoCurrentDoc();
    if (!doc) { window.engoToast('افتح ملف الأول'); return; }
    if (mode === 'ai') {
      searching = true;
      await runAiSearch(q);
      searching = false;
      return;
    }
    searching = true;
    box.innerHTML = '<div class="chat-empty">بدور…</div>';
    const nq = normalize(q);
    const hits = [];
    const pages = window.engoPageCount();
    for (let p = 1; p <= pages; p++) {
      const { raw, norm } = await pageText(doc.id, p);
      let i = norm.indexOf(nq);
      while (i !== -1 && hits.length < 200) {
        hits.push({ page: p, snippet: snippet(raw, i, q.length) });
        i = norm.indexOf(nq, i + nq.length);
      }
      if (hits.length >= 200) break;
      if (p % 20 === 0) box.innerHTML = `<div class="chat-empty">بدور… وصلت لصفحة ${p}</div>`;
    }
    searching = false;
    renderHits(hits.slice(0, 200), 'اتلقت');
  }

  /* ---------- tags ---------- */
  const TAG_COLORS = ['#4d6bff', '#ff5252', '#ffd740', '#40c4ff', '#69f0ae', '#ff8a65', '#b388ff'];
  let activeFilter = null; // tag id

  async function allTags() {
    return (await window.engoIdbAll('tags')) || [];
  }
  async function createTag(name) {
    const tags = await allTags();
    const color = TAG_COLORS[tags.length % TAG_COLORS.length];
    const tag = { id: 't' + Date.now().toString(36), name, color };
    await window.engoIdbPut('tags', tag);
    return tag;
  }

  async function renderTagFilter() {
    const tags = await allTags();
    const row = $id('tag-filter');
    row.innerHTML = '';
    if (!tags.length) { row.classList.add('hidden'); return; }
    row.classList.remove('hidden');
    const mk = (label, id, color) => {
      const b = document.createElement('button');
      b.className = 'tag-chip' + (activeFilter === id ? ' active' : '');
      b.innerHTML = (color ? `<i style="background:${color}"></i>` : '') + label;
      b.onclick = () => { activeFilter = (activeFilter === id ? null : id); renderTagFilter(); window.engoRefreshRecent(); };
      return b;
    };
    row.appendChild(mk('الكل', null, null));
    for (const t of tags) row.appendChild(mk(t.name, t.id, t.color));
  }

  async function openTagPicker(docId) {
    const tags = await allTags();
    const doc = await window.engoIdbGet('docs', docId);
    const list = $id('tag-picker-list');
    list.innerHTML = '';
    const docTags = doc.tags || [];
    for (const t of tags) {
      const on = docTags.includes(t.id);
      const b = document.createElement('button');
      b.className = 'tag-chip' + (on ? ' active' : '');
      b.innerHTML = `<i style="background:${t.color}"></i>` + t.name;
      b.onclick = async () => {
        const d = await window.engoIdbGet('docs', docId);
        d.tags = d.tags || [];
        const i = d.tags.indexOf(t.id);
        i === -1 ? d.tags.push(t.id) : d.tags.splice(i, 1);
        await window.engoIdbPut('docs', d);
        openTagPicker(docId);
        window.engoRefreshRecent();
      };
      list.appendChild(b);
    }
    $id('tag-picker').dataset.docId = docId;
    $id('tag-picker').classList.remove('hidden');
  }

  function filterDocs(docs) {
    if (!activeFilter) return docs;
    return docs.filter(d => (d.tags || []).includes(activeFilter));
  }

  async function tagDots(doc) {
    const tags = await allTags();
    return (doc.tags || [])
      .map(id => tags.find(t => t.id === id))
      .filter(Boolean)
      .map(t => `<i class="tag-dot" style="background:${t.color}" title="${t.name}"></i>`)
      .join('');
  }

  function init() {
    $id('btn-search').onclick = () => {
      if (!window.engoCurrentDoc()) { window.engoToast('افتح ملف الأول'); return; }
      $id('search-sheet').classList.remove('hidden');
      $id('search-input').focus();
    };
    $id('search-close').onclick = () => $id('search-sheet').classList.add('hidden');
    $id('search-tab-text').onclick = () => { mode = 'text'; syncTabs(); };
    $id('search-tab-ai').onclick = () => { mode = 'ai'; syncTabs(); };
    function syncTabs() {
      $id('search-tab-text').classList.toggle('active', mode === 'text');
      $id('search-tab-ai').classList.toggle('active', mode === 'ai');
      $id('search-input').placeholder = mode === 'ai' ? 'اسأل عن أي حاجة في المستند (حتى handwriting)...' : 'كلمة أو جملة...';
    }
    $id('search-go').onclick = runSearch;
    $id('search-input').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); runSearch(); }
    });
    $id('btn-new-tag').onclick = async () => {
      const name = $id('new-tag-name').value.trim();
      if (!name) return;
      $id('new-tag-name').value = '';
      await createTag(name);
      renderTagFilter();
      const docId = $id('tag-picker').dataset.docId;
      if (docId) openTagPicker(docId);
    };
    $id('tag-picker-close').onclick = () => {
      $id('tag-picker').classList.add('hidden');
      renderTagFilter();
    };
    renderTagFilter();
  }

  window.addEventListener('DOMContentLoaded', init);
  return { filterDocs, tagDots, openTagPicker, renderTagFilter };
})();

window.engoOpenTagPicker = id => EngoSearch.openTagPicker(id);
window.engoFilterDocs = docs => EngoSearch.filterDocs(docs);
window.engoTagDots = doc => EngoSearch.tagDots(doc);
window.engoRenderTagFilter = () => EngoSearch.renderTagFilter();
