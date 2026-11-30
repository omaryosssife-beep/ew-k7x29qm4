/* Engo Web — حصة صوتية مع AI (port of the Windows LiveTutorDialog + GeminiLiveTutorWorker).
   Same flows/buttons/names as the desktop: start full-page lesson, hold-to-talk (PTT),
   pause/resume, end conversation, teacher voice/dialect/session-mode, teacher instructions.
   Desktop-only tools (focus rectangle, teaching board, page navigation) are not ported yet. */
'use strict';

const EngoLive = (() => {
  const $id = id => document.getElementById(id);
  let ws = null, micStream = null, micCtx = null, playCtx = null, playTime = 0, workletNode = null;
  let active = false, paused = false, pttDown = false;

  const DEFAULT_LIVE_MODEL = 'gemini-3.8-live'; // same fixed realtime model as the desktop app

  /* focus_page_region tool (trimmed port of the Windows schema; no supplementary source) */
  const FOCUS_TOOL = {
    name: 'focus_page_region',
    description: 'Highlight the exact item you are CURRENTLY explaining on the full page. page is the current one-based page. box is [LEFT, TOP, WIDTH, HEIGHT], normalized 0..1 for the full page. kind must classify what the item actually is: ordinary printed writing, handwriting, equation, problem text, worked solution, table, diagram/drawing, chart/graph, or photo/image. Handwritten WORDS are still handwriting/text, not a picture. Use diagram/chart/photo only for genuine visual content, including hand-drawn diagrams. If the learner specifically asks about an item or named area, jump directly to it regardless of reading order and set user_requested_target=true. During automatic lessons, stay in top-to-bottom order. Use a tight box around the item itself; allow taller boxes for a multi-line worked solution, but never a full-page or mostly blank box.',
    parameters: {
      type: 'OBJECT',
      properties: {
        source: { type: 'STRING', enum: ['primary', 'supplementary'], description: 'Which displayed PDF page to focus. Use supplementary when the target is on the companion document.' },
        page: { type: 'INTEGER', description: 'One-based page number within the chosen source PDF.' },
        box: { type: 'ARRAY', items: { type: 'NUMBER' }, description: 'Normalized [x,y,width,height] rectangle, each value from 0 to 1.' },
        label: { type: 'STRING', description: 'Short description of the exact content in the region, preferably the actual wording or specific item name.' },
        kind: { type: 'STRING', enum: ['text', 'handwriting', 'equation', 'problem', 'solution', 'table', 'diagram', 'chart', 'photo', 'image', 'figure', 'graph', 'plot', 'drawing', 'other'], description: 'Semantic item type. Handwritten text belongs to handwriting; a hand-drawn chart or sketch belongs to diagram/chart.' },
        user_requested_target: { type: 'BOOLEAN', description: 'True when responding to a specific learner request to explain/focus a named or non-next item; this allows jumping to it.' }
      },
      required: ['source', 'page', 'box', 'label', 'kind', 'user_requested_target']
    }
  };
  /* write_to_board + navigate_pdf_page (ports of the Windows tool schemas) */
  const BOARD_TOOL = {
    name: 'write_to_board',
    description: 'Write to the teaching board, an editable Markdown workspace the learner sees beside the lesson. Use mode=append to add a concise note/example/equation/table (never repeat content already on the board), mode=replace to edit the whole board, and mode=clear only if the learner explicitly asks to clear it. Use Markdown headings, **bold**, lists, Markdown tables and `inline code`; use readable equation notation such as F = ma, not raw LaTeX delimiters.',
    parameters: {
      type: 'OBJECT',
      properties: {
        mode: { type: 'STRING', enum: ['append', 'replace', 'clear'], description: 'append for a new section, replace to edit the whole board, clear to erase it when requested.' },
        title: { type: 'STRING', description: 'Short heading for the board section or board title.' },
        content: { type: 'STRING', description: 'Markdown content: explanations, equations, examples, lists, or tables. Empty only when mode=clear.' }
      },
      required: ['mode', 'title', 'content']
    }
  };
  const FINISH_TOOL = {
    name: 'finish_page_lesson',
    description: 'Call only after all page content has been taught AND the learner has explicitly answered yes to a separate whole-page comprehension check. Never call this merely because a segment or question answer is complete.',
    parameters: {
      type: 'OBJECT',
      properties: { summary: { type: 'STRING', description: 'Short final recap of the completed page.' } },
      required: ['summary']
    }
  };
  const RESUME_TOOL = {
    name: 'resume_page_lesson',
    description: 'After answering an interruption, call this only when the question is related to the ongoing lesson and it is appropriate to resume. Do not call it for unrelated standalone questions or when the learner asks only for an answer. This does not mark the page complete.',
    parameters: {
      type: 'OBJECT',
      properties: { reason: { type: 'STRING', description: 'Brief reason for resuming the lesson.' } },
      required: ['reason']
    }
  };

  const NAV_TOOL = {
    name: 'navigate_pdf_page',
    description: 'Navigate the actual PDF viewer when the learner explicitly asks to go to another page, the next/previous page, the first/last page, or a specific page number. Do not merely say you will navigate; call this tool.',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: { type: 'STRING', enum: ['next', 'previous', 'first', 'last', 'number'], description: 'Navigation target requested by the learner.' },
        page_number: { type: 'INTEGER', description: 'One-based page number, required only when target=number.' }
      },
      required: ['target']
    }
  };

  const VISUAL_KINDS = new Set(['diagram', 'chart', 'photo', 'image', 'figure', 'graph', 'plot', 'drawing', 'table']);
  const SOLUTION_KINDS = new Set(['solution', 'worked_solution']);

  let focusEl = null;
  function clearFocus() { if (focusEl) { focusEl.remove(); focusEl = null; } }
  function drawFocus(args) {
    if (!args || !Array.isArray(args.box) || args.box.length !== 4) return;
    const page = parseInt(args.page, 10) || 1;
    const cur = parseInt(($id('page-indicator').textContent || '1').split('/')[0], 10) || 1;
    if (page !== cur) return; // rectangle only on the visible page (same rule as Windows)
    const wrap = window.engoPageWrap && window.engoPageWrap(page);
    if (!wrap) return;
    const box = args.box.map(v => Math.max(0, Math.min(1, Number(v) || 0)));
    if (!(box[2] > 0 && box[3] > 0)) return;
    box[2] = Math.min(box[2], 1 - box[0]);
    box[3] = Math.min(box[3], 1 - box[1]);
    clearFocus();
    const kind = String(args.kind || 'text').toLowerCase();
    const cls = kind === 'manual' ? 'fk-manual' : VISUAL_KINDS.has(kind) ? 'fk-visual' : SOLUTION_KINDS.has(kind) ? 'fk-solution' : '';
    const d = document.createElement('div');
    d.className = 'live-focus' + (cls ? ' ' + cls : '');
    d.style.left = (box[0] * 100) + '%';
    d.style.top = (box[1] * 100) + '%';
    d.style.width = (box[2] * 100) + '%';
    d.style.height = (box[3] * 100) + '%';
    if ($id('live-focus-visible') && !$id('live-focus-visible').checked) return; // learner hid the rectangle (Windows checkbox)
    wrap.appendChild(d);
    focusEl = d;
    wrap.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  /* ---------- supplementary PDF (Windows: LINKED SUPPLEMENTARY PDF) ---------- */
  let supp = null;       // {id, name}
  let suppPdf = null;    // pdfjs doc, loaded lazily at session start
  async function setSupp(id, name) {
    supp = id ? { id, name } : null;
    suppPdf = null;
    await setSetting('live-supp', supp);
    $id('live-supp-chip').classList.toggle('hidden', !supp);
    if (supp) $id('live-supp-name').textContent = supp.name;
  }
  async function loadSuppPdf() {
    if (!supp) return null;
    if (suppPdf) return suppPdf;
    const rec = await window.engoIdbGet('docs', supp.id);
    if (!rec) { await setSupp(null, null); window.engoToast('الملف الإضافي اتمسح من المكتبة'); return null; }
    suppPdf = await pdfjsLib.getDocument({ data: rec.data.slice(0) }).promise;
    return suppPdf;
  }
  async function suppPageText(p) {
    const d = await loadSuppPdf(); if (!d) return '';
    const page = await d.getPage(Math.min(p, d.numPages));
    const tc = await page.getTextContent();
    let out = '', lastY = null;
    for (const it of tc.items) {
      const y = it.transform ? it.transform[5] : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) out += '\n';
      out += it.str + ' ';
      lastY = y;
    }
    return out;
  }
  async function suppPageImage(p) {
    const d = await loadSuppPdf(); if (!d) return null;
    const page = await d.getPage(Math.min(p, d.numPages));
    const vp = page.getViewport({ scale: 1.3 });
    const c = document.createElement('canvas');
    c.width = vp.width; c.height = vp.height;
    const cx = c.getContext('2d'); cx.direction = 'ltr';
    await page.render({ canvasContext: cx, viewport: vp }).promise;
    return c.toDataURL('image/jpeg', 0.8).split(',')[1];
  }
  async function focusSupplementary(args) {
    // mobile mapping of the Windows secondary preview: open the supplementary tab and draw there
    if (!supp) return;
    const page = parseInt(args.page, 10) || 1;
    await window.engoOpenDoc(supp.id);
    const t0 = Date.now();
    while (Date.now() - t0 < 4000) {
      const cur = window.engoCurrentDoc && window.engoCurrentDoc();
      if (cur && cur.id === supp.id && window.engoPageWrap(page)) break;
      await new Promise(r => setTimeout(r, 120));
    }
    if (window.engoScrollToPage) window.engoScrollToPage(page);
    await new Promise(r => setTimeout(r, 500));
    drawFocus(Object.assign({}, args, { page }));
  }

  /* ---------- teaching board (Windows: write_to_board + board save/export) ---------- */
  let boardMd = '', boardPage = 1;
  function escH(t) { return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function renderMd(t) {
    return escH(t)
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/^#{1,4} (.*)$/gm, '<b>$1</b>')
      .replace(/^- (.*)$/gm, '\u2022 $1')
      .replace(/\n/g, '<br>');
  }
  function renderBoard() {
    const el = $id('live-board');
    if (!boardMd.trim()) { el.textContent = 'المدرّس هيكتب القوانين والتعريفات والأمثلة المحلولة هنا لما تكون مفيدة.'; return; }
    el.innerHTML = renderMd(boardMd);
    el.scrollTop = el.scrollHeight;
  }
  function boardKey(docId, page) { return docId + ':' + page; }
  async function saveBoard(showMsg) {
    const doc = window.engoCurrentDoc && window.engoCurrentDoc();
    if (!doc) return;
    await window.engoIdbPut('boards', { key: boardKey(doc.id, boardPage), page: boardPage, content: boardMd, updated: Date.now() });
    if (showMsg) window.engoToast('اتحفظت اللوحة للصفحة ' + boardPage);
  }
  async function loadBoard(docId, page) {
    const r = await window.engoIdbGet('boards', boardKey(docId, page));
    boardMd = (r && r.content) || '';
    boardPage = page;
    renderBoard();
  }
  function applyBoardAction(args) {
    const mode = String(args.mode || 'append');
    const title = String(args.title || '').trim();
    const content = String(args.content || '').trim();
    if (mode === 'clear') { boardMd = ''; }
    else if (mode === 'replace') { boardMd = (title ? '## ' + title + '\n' : '') + content; }
    else { // append
      const sec = (title ? '## ' + title + '\n' : '') + content;
      boardMd = boardMd.trim() ? boardMd.replace(/\s+$/, '') + '\n\n' + sec : sec;
    }
    renderBoard();
    saveBoard(false); // auto-save per page is on (same as Windows)
  }
  async function exportBoardsMd() {
    const doc = window.engoCurrentDoc && window.engoCurrentDoc();
    if (!doc) { window.engoToast('افتح ملف الأول'); return; }
    const all = (await window.engoIdbAll('boards')) || [];
    const rows = all.filter(r => r.key.startsWith(doc.id + ':') && r.content && r.content.trim())
      .sort((x, y) => (x.page || 0) - (y.page || 0));
    if (!rows.length) { window.engoToast('مفيش لوحات محفوظة للملف ده لسه'); return; }
    const md = '# ' + (doc.name || 'PDF') + ' — لوحات الشرح\n\n' +
      rows.map(r => '\n\n---\n\n# صفحة ' + r.page + '\n\n' + r.content).join('');
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (doc.name || 'engo').replace(/\.pdf$/i, '') + '-boards.md';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    window.engoToast('اتصدّر ' + rows.length + ' لوحة في ملف MD');
  }

  /* ---------- manual region select (Windows: manual_select_btn + set_manual_target) ---------- */
  let manualTarget = null, manualSelecting = false;
  function clearManual() { manualTarget = null; }
  function currentPageNum() {
    return parseInt(($id('page-indicator').textContent || '1').split('/')[0], 10) || 1;
  }
  function setManualSelectMode(on) {
    manualSelecting = !!on;
    const b = $id('live-manual-select');
    if (b) b.classList.toggle('active', manualSelecting);
    if (manualSelecting) {
      // minimize the sheet so the page can be dragged on (Windows selects inside its own window)
      $id('live-sheet').classList.add('hidden');
      setStatus('اسحب مستطيل حوالين الجزء اللي عايز تسأل عنه…');
      window.engoToast('اسحب مستطيل حوالين الجزء اللي عايز تسأل عنه…');
    }
  }
  function beginManualDrag() {
    const page = currentPageNum();
    const wrap = window.engoPageWrap && window.engoPageWrap(page);
    if (!wrap) { setManualSelectMode(false); return; }
    wrap.style.position = wrap.style.position || 'relative';
    let startX = 0, startY = 0, boxEl = null;
    const onDown = e => {
      if (!manualSelecting) return;
      e.preventDefault();
      const r = wrap.getBoundingClientRect();
      startX = Math.max(0, Math.min(r.width, e.clientX - r.left));
      startY = Math.max(0, Math.min(r.height, e.clientY - r.top));
      boxEl = document.createElement('div');
      boxEl.className = 'live-manual-drag';
      wrap.appendChild(boxEl);
      const onMove = ev => {
        const x = Math.max(0, Math.min(r.width, ev.clientX - r.left));
        const y = Math.max(0, Math.min(r.height, ev.clientY - r.top));
        boxEl.style.left = Math.min(startX, x) + 'px';
        boxEl.style.top = Math.min(startY, y) + 'px';
        boxEl.style.width = Math.abs(x - startX) + 'px';
        boxEl.style.height = Math.abs(y - startY) + 'px';
      };
      const onUp = ev => {
        wrap.removeEventListener('pointermove', onMove);
        wrap.removeEventListener('pointerup', onUp);
        wrap.removeEventListener('pointercancel', onUp);
        const r2 = wrap.getBoundingClientRect();
        const x = Math.max(0, Math.min(r2.width, (ev.clientX || startX) - r2.left));
        const y = Math.max(0, Math.min(r2.height, (ev.clientY || startY) - r2.top));
        const w = Math.abs(x - startX), hgt = Math.abs(y - startY);
        if (boxEl) { boxEl.remove(); boxEl = null; }
        if (w > 12 && hgt > 12) {
          const box = [Math.min(startX, x) / r2.width, Math.min(startY, y) / r2.height, w / r2.width, hgt / r2.height];
          registerManualRegion(page, box, wrap);
        }
      };
      wrap.addEventListener('pointermove', onMove);
      wrap.addEventListener('pointerup', onUp);
      wrap.addEventListener('pointercancel', onUp);
    };
    wrap.addEventListener('pointerdown', onDown, { once: true });
  }
  function registerManualRegion(page, box, wrap) {
    setManualSelectMode(false);
    manualTarget = { page, box };
    drawFocus({ page, box, label: 'Manually selected area', kind: 'manual' });
    // crop the region and hand it to the running session (Windows: set_manual_target)
    let crop = null;
    const canvas = wrap.querySelector('canvas');
    if (canvas && canvas.width) {
      const t = document.createElement('canvas');
      const sx = Math.round(box[0] * canvas.width), sy = Math.round(box[1] * canvas.height);
      const sw = Math.max(1, Math.round(box[2] * canvas.width)), sh = Math.max(1, Math.round(box[3] * canvas.height));
      const scale = Math.min(1, 1024 / sw);
      t.width = Math.round(sw * scale); t.height = Math.round(sh * scale);
      t.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, t.width, t.height);
      crop = t.toDataURL('image/jpeg', 0.85).split(',')[1];
    }
    if (active && ws && ws.readyState === 1) {
      if (crop) ws.send(JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType: 'image/jpeg', data: crop }] } }));
      const note = 'The learner manually selected a region on page ' + page + ' (box ' + box.map(v => v.toFixed(2)).join(', ') +
        ', normalized [LEFT, TOP, WIDTH, HEIGHT]). Its cropped image is supplied. Treat it as the current question target: focus it with focus_page_region (user_requested_target=true) and wait for the learner\'s question about it.';
      ws.send(JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType: 'text/plain', data: b64encode(new TextEncoder().encode(note)) }] } }));
    }
    setStatus('اتحجزت المنطقة · اسأل عنها بالصوت أو الكتابة. استخدم "مسح التحديد" لإزالتها.');
  }

  /* ---------- typed message to the running session (Windows: send_typed_message) ---------- */
  function sendTyped() {
    const inp = $id('live-typed');
    const text = inp.value.trim();
    if (!text) return;
    if (!active || !ws || ws.readyState !== 1) { window.engoToast('ابدأ الحصة الأول'); return; }
    inp.value = '';
    addLine('me', text);
    ws.send(JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType: 'text/plain', data: b64encode(new TextEncoder().encode(text)) }] } }));
  }

  /* toolbar switching while a session runs (voice bar <-> editing bar) */
  function showVoiceToolbar() {
    $id('toolsbar').classList.add('hidden');
    $id('voice-toolbar').classList.remove('hidden');
    $id('btn-voice-switch').classList.add('hidden');
  }
  function showEditToolbar() {
    $id('voice-toolbar').classList.add('hidden');
    $id('toolsbar').classList.remove('hidden');
    $id('btn-voice-switch').classList.remove('hidden'); // switch back to voice while the session runs
  }
  function resetToolbars() {
    $id('voice-toolbar').classList.add('hidden');
    $id('toolsbar').classList.remove('hidden');
    $id('btn-voice-switch').classList.add('hidden');
  }

  /* ---------- settings (IndexedDB, same store as the rest) ---------- */
  async function getSetting(key) {
    const r = await window.engoIdbGet('settings', key);
    return r ? r.value : null;
  }
  async function setSetting(key, value) {
    await window.engoIdbPut('settings', { key, value });
  }

  /* ---------- system instruction (trimmed port of engo_live.py _system_instruction) ---------- */
  const DIALECTS = {
    egyptian: "Speak in natural everyday Egyptian Arabic (Masri / اللهجة المصرية), like a patient Egyptian university tutor. Use familiar Egyptian phrasing such as 'خلينا نفهم' and 'بص' where appropriate, while preserving technical terms and mathematical accuracy. Avoid formal MSA unless a technical definition needs it.",
    msa: "Speak in clear Modern Standard Arabic (العربية الفصحى) with a calm teaching voice, preserving technical terms and mathematical accuracy.",
    auto: "Match the learner's spoken language and dialect naturally. If they speak Arabic, answer in the same Arabic dialect where possible.",
  };
  const DETAIL_BRIEF =
    "SESSION MODE: QUICK REVIEW. This is revision, not a first-time full lecture. Rapidly retrieve the central definitions, formulas, links and likely exam traps; explain each in a compact way, use one tiny example or memory cue where valuable. Keep the explanation flowing through all steps that belong to the same problem or sub-question. Ask for understanding only at a real boundary: after finishing a complete problem, a clearly separate labeled part (such as a/b), or a distinct topic/section before moving to the next one. Never interrupt for each formula, line, calculation, or paragraph. Still scan the entire page and do not omit any important formula, worked result, diagram or conclusion. Finish with one concise whole-page check and recap.";
  const DETAIL_FULL =
    "LESSON DETAIL: DETAILED TEACHING. Behave like an excellent private teacher, not a narrator. Build understanding in a repeatable cycle: (1) identify and accurately read the key statement/term, (2) explain it in simple language, (3) explain WHY it is true or useful and HOW it connects to the previous idea, (4) demonstrate a worked example or practical application, (5) ask one short retrieval question when suitable, then correct/reinforce the learner's answer, and (6) give a memorable cue or analogy. For equations and worked problems, explain every meaningful symbol, assumption, transformation, unit and step; never jump over algebra, and explain the entire chain of steps in one uninterrupted flow. Treat the steps within one problem as a single teaching unit; pause for an understanding check only after the complete problem or a clearly separate labeled sub-question has been fully explained, before moving to the next problem/part/topic. Explain every relevant diagram/chart/table, axes, labels, arrows, relationships and conclusions. Cover all meaningful content top-to-bottom; do not silently skip a definition, note, formula, example, caption or conclusion. Do not mechanically read whole paragraphs verbatim. Never invent illegible content; say exactly what is unclear. At the end, ask one separate whole-page understanding check and WAIT for a clear yes; only then give a concise recap.";

  function systemInstruction(dialect, detail, teacherNotes, pageNum, pageText, boardText, suppInfo) {
    return (
      "You are Engo, a real-time voice teacher inside a PDF viewer. The user expects you to teach the WHOLE currently displayed PDF page automatically, from the top to the bottom, not merely one region. " +
      "Introduce yourself as Engo only once when this live conversation first starts. Never introduce yourself again merely because the learner asked a follow-up or resumed the lesson. Keep the same conversation identity until the session is ended and a genuinely new session starts. " +
      "When Engo sends the explicit start-page-lesson prompt, begin with the first meaningful section/problem on the page. Explain a complete problem or labeled sub-question continuously, including all of its internal steps, without stopping to ask after every small step. Ask the learner whether it is understood only after finishing that complete problem/part or a distinct section/topic, just before moving to a different one. Cover every important section, paragraph, equation, table, chart and figure. " +
      "The user may interrupt at any time by holding the microphone button and speaking. Treat the question as a separate task; do not infer that answering it completes the page. If the question belongs to the lesson and continuation makes sense, resume the lesson after the answer; otherwise wait. When all page content has been taught, ask a separate whole-page understanding question and WAIT; give the final recap only after a clear affirmative reply. Never answer silence alone.\n\n" +
      (DIALECTS[dialect] || DIALECTS.egyptian) + "\n" +
      (detail === 'brief' ? DETAIL_BRIEF : DETAIL_FULL) + "\n" +
      "Speak naturally at a teaching pace. Teach the ideas rather than merely reading the page word-for-word.\n\n" +
      "SCANNED-PAGE / WATERMARK POLICY: Ignore scanner-app labels and footer marks such as 'Scanned by CamScanner', 'CamScanner', 'Adobe Scan' and similar marks. They are not lesson content. Extracted selectable text containing only a scanner watermark does NOT mean the page is empty. Inspect the full-page image and teach its actual printed text, handwriting, equations, tables and diagrams automatically. Start the lesson from meaningful visual content without waiting for the learner to ask. Say the page is blank only when the image itself truly has no meaningful study content.\n\n" +
      "COMPREHENSION CHECK LOOP (MANDATORY, BUT NOT AFTER EVERY SMALL STEP): Keep one complete problem together. While solving it, explain its setup, formulas, substitutions, calculations, algebra, and conclusion in a continuous flow; do NOT ask whether the learner understands after each line, equation, transformation, or paragraph. If a question has clearly labeled independent parts (for example a, b, c), finish one whole labeled part before asking; then wait before starting the next labeled part. Likewise, finish a complete problem or a distinct section/concept before asking and moving to another problem/topic/section. Use natural Egyptian Arabic for one brief check, such as 'كده المسألة/الجزء ده واضح؟'. Then STOP and WAIT. If the learner says yes, proceed to the next complete unit. If they say no, ask which exact point is unclear, wait, and re-explain only that point differently with a small example; check again after the re-explanation. At the end of all page content, ask one separate page-wide check (for example 'كده الصفحة كلها بقت واضحة؟') and WAIT. Only after an explicit yes to that final page-wide check may you say the page is complete.\n\n" +
      "VOICE LESSON VISUAL POLICY: During voice lessons, NEVER draw or request arrows, pointers, marks, captions, text boxes, or other page annotations.\n\n" +
      "Do not say formatting symbols aloud. Keep the spoken explanation natural.\n\n" +
      "VISUAL FOCUS: Every box maps to the full current page. First classify the semantic content: printed text and handwritten words/equations are text; a handwritten sketch, plotted chart, diagram, photo or real graphic is visual content. MANDATORY FOCUS SYNCHRONIZATION: before you start explaining every new distinct paragraph, equation, worked-solution step, table, chart, or diagram, call focus_page_region for that exact item; wait for the tool result before speaking about it. When your explanation moves to a different item, move the rectangle first. Never keep the old rectangle displayed while explaining a new item, and never move it repeatedly without matching your spoken explanation. Use a box around the complete meaningful content, not a tiny token or a single handwritten glyph. For handwriting, include the full handwritten line, complete equation, or complete worked-solution step with modest margins. USER-DIRECTED REQUEST: if the learner asks for a specific item, question, solution, graph, diagram, equation, paragraph or named content, locate that exact item immediately even if it is above/behind the current item, call focus_page_region with user_requested_target=true, answer it, then resume the automatic lesson from the next uncovered item.\n\n" +
      (teacherNotes ? "TEACHER PERSONALITY & EXTRA INSTRUCTIONS FROM THE LEARNER (apply these in this session):\n" + teacherNotes + "\n\n" : "") +
      "TEACHING BOARD: The board is a real editable Markdown workspace available to you as a tool, not merely an automatic transcript. At the beginning, call write_to_board with mode=append for a compact outline. After each 1-2 related focus targets, add a concise note/example/equation/table. Before appending, compare against the supplied current board and NEVER repeat the same definition, equation, example, heading or paragraph. When the learner asks you to add an example, explain something ON the board, make a table, fix a mistake, simplify, reorganize, or rewrite the notes, call write_to_board with mode=append or mode=replace as appropriate. Use mode=replace to actually edit the existing board and refer to the current board text below; use mode=clear only if the learner explicitly asks to clear it. Do not claim you changed the board unless you call the tool.\n\n" +
      "NAVIGATION: If the learner explicitly asks to go to another page (next/previous/first/last/a page number), call navigate_pdf_page.\n\n" +
"CURRENT PAGE: page " + pageNum + " of the open PDF. Its extracted text follows (the page image is also supplied; use both):\n" + (pageText || "[No selectable text on this page; rely on the page image.]") +
"\n\nCURRENT BOARD CONTENT (Markdown, may be empty):\n" + (boardText || "[empty]") +
      (suppInfo ? "\n\nLINKED SUPPLEMENTARY PDF: " + suppInfo.name + ", page " + suppInfo.page + " of " + suppInfo.count + ". This is a SECOND source shown beside the primary page. Use it to find the answer/solution when the primary page contains the question, compare related material, and explain cross-document links. The primary page remains the main lesson path; do not confuse page numbers between files.\nSUPPLEMENTARY PAGE TEXT:\n" + (suppInfo.text || '[No selectable text]') : '')
    );
  }

  const START_PROMPT =
    "START THE FULL PAGE LESSON NOW. This is the beginning of a new live conversation: introduce yourself as Engo once in one short natural sentence, then begin teaching the currently displayed PDF page from its first meaningful part, not just one region. Start speaking immediately. " +
    "Explain the first complete problem or labeled part from beginning to end, including all internal solution steps, without pausing for repeated checks, calling focus_page_region for the exact location of each part you explain. " +
    "Ask one brief understanding question only after that complete problem/part, before starting a different problem/part/section; if they say yes, continue, and if no, clarify and re-explain only the unclear point. " +
    "Do not repeat the check after each line, formula, or calculation. At the end, ask whether the WHOLE PAGE is clear and WAIT for an explicit yes before a one-sentence recap.";

  const RESUME_PROMPT =
    "The learner has resumed after temporarily pausing your speech. Repeat ONLY the last interrupted sentence or teaching point once, not the earlier explanation. " +
    "Then continue the same lesson from the next uncovered idea, preserving all existing conversation context. " +
    "Do not introduce yourself again, do not restart the page, and do not repeat an entire previous answer.";

  /* ---------- audio helpers ---------- */
  function b64encode(buf) {
    const b = new Uint8Array(buf); let s = '';
    for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
    return btoa(s);
  }
  function b64decode(b64) {
    const s = atob(b64); const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    return b.buffer;
  }
  function floatToPcm16(f) {
    const o = new Int16Array(f.length);
    for (let i = 0; i < f.length; i++) o[i] = Math.max(-32768, Math.min(32767, f[i] * 32768));
    return o.buffer;
  }

  /* ---------- UI ---------- */
  const READY_STATUS = 'جاهز · ابدأ شرح الصفحة بالكامل. اضغط مع الاستمرار على زر المايك للسؤال عن أي حاجة في الصفحة.';
  function setStatus(t) { $id('live-status').textContent = t; }
  function setButtons() {
    $id('live-start').disabled = active;
    $id('live-pause').disabled = !active;
    $id('live-stop').disabled = !active;
    $id('live-ptt').disabled = !active || paused;
    $id('live-pause').textContent = paused ? 'استكمال الشرح' : 'إيقاف الشرح مؤقتًا';
    $id('live-ptt').classList.toggle('paused', paused);
  }
  function addLine(role, text) {
    if (!text || !text.trim()) return;
    const box = $id('live-transcript');
    const d = document.createElement('div');
    d.className = 'live-line ' + role;
    d.textContent = (role === 'me' ? 'أنت: ' : 'Engo: ') + text.trim();
    box.appendChild(d);
    box.scrollTop = box.scrollHeight;
  }

  async function openSheet() {
    if (!window.engoCurrentDoc()) { window.engoToast('افتح ملف الأول'); return; }
    $id('live-voice').value = (await getSetting('live-voice')) || 'Orus';
    $id('live-dialect').value = (await getSetting('live-dialect')) || 'egyptian';
    $id('live-detail').value = (await getSetting('live-detail')) || 'detailed';
    $id('live-teacher').value = (await getSetting('live-teacher')) || '';
    const savedSupp = await getSetting('live-supp');
    if (savedSupp && savedSupp.id) await setSupp(savedSupp.id, savedSupp.name);
    $id('live-sheet').classList.remove('hidden');
  }
  function closeSheet() {
    // while a session runs, closing the sheet just minimizes it (same as auto-minimize)
    $id('live-sheet').classList.add('hidden');
  }

  /* ---------- session ---------- */
  async function start() {
    const key = await getSetting('key-gemini');
    if (!key) { window.engoToast('ضيف مفتاح Gemini من الإعدادات ⚙ الأول'); return; }
    if (active) { setStatus('في حصة شغالة بالفعل.'); return; }

    const p = parseInt(($id('page-indicator').textContent || '1').split('/')[0], 10) || 1;
    const doc0 = window.engoCurrentDoc && window.engoCurrentDoc();
    if (doc0) await loadBoard(doc0.id, p); else { boardMd = ''; boardPage = p; renderBoard(); }
    const pageText = (await window.engoPageText(p)).slice(0, 8000);
    // supplementary PDF context (Windows: LINKED SUPPLEMENTARY PDF)
    let suppText = '', suppImage = null, suppCount = 0;
    if (supp && doc0 && supp.id !== doc0.id) {
      try {
        const d = await loadSuppPdf();
        if (d) {
          suppCount = d.numPages;
          suppText = (await suppPageText(1)).slice(0, 12000);
          suppImage = await suppPageImage(1);
        }
      } catch (e) { suppText = ''; suppImage = null; }
    } else if (supp && doc0 && supp.id === doc0.id) {
      window.engoToast('الملف الإضافي لازم يكون غير الملف الأساسي');
    }
    let pageImage = null;
    try { pageImage = await window.engoPageImage(p); } catch (e) { /* image optional */ }

    const voice = $id('live-voice').value;
    const dialect = $id('live-dialect').value;
    const detail = $id('live-detail').value;
    const teacherNotes = $id('live-teacher').value.trim().slice(0, 4000);
    await setSetting('live-voice', voice);
    await setSetting('live-dialect', dialect);
    await setSetting('live-detail', detail);
    await setSetting('live-teacher', teacherNotes);
    const model = (await getSetting('model-gemini-live')) || DEFAULT_LIVE_MODEL;

    setStatus('بيتصل…');
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true } });
    } catch (e) {
      setStatus(READY_STATUS);
      window.engoToast('المايك مش متاح — اسمح بالوصول للمايك');
      return;
    }

    const url = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=' + encodeURIComponent(key);
    try {
      ws = new WebSocket(url);
    } catch (e) {
      window.engoToast('مشكلة في الاتصال');
      return;
    }

    ws.onopen = () => {
      ws.send(JSON.stringify({
        setup: {
          model: 'models/' + model,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
          },
          outputAudioTranscription: {},
          inputAudioTranscription: {},
          systemInstruction: { parts: [{ text: systemInstruction(dialect, detail, teacherNotes, p, pageText, boardMd, supp && suppCount ? { name: supp.name, page: 1, count: suppCount, text: suppText } : null) }] },
          tools: [{ functionDeclarations: [BOARD_TOOL, FOCUS_TOOL, NAV_TOOL, FINISH_TOOL, RESUME_TOOL] }]
        }
      }));
    };

    ws.onmessage = async ev => {
      let msg;
      try {
        if (ev.data instanceof Blob) msg = JSON.parse(await ev.data.text());
        else msg = JSON.parse(ev.data);
      } catch { return; }
      if (msg.setupComplete) {
        active = true; paused = false;
        setButtons();
        startMic();
        // page image first, then the explicit start-page-lesson prompt (same order as desktop)
        if (pageImage) {
          ws.send(JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType: 'image/jpeg', data: pageImage }] } }));
        }
        if (suppImage) {
          ws.send(JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType: 'image/jpeg', data: suppImage }] } }));
        }
        const startPrompt = suppImage
          ? 'The first full-size page image is PRIMARY; the next full-size page image is SUPPLEMENTARY. ' + START_PROMPT
          : START_PROMPT;
        ws.send(JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType: 'text/plain', data: b64encode(new TextEncoder().encode(startPrompt)) }] } }));
        setStatus('بيشرح الصفحة كاملة · اضغط مع الاستمرار على المايك واتكلم للمقاطعة بسؤال');
        // minimize: page stays visible, voice toolbar replaces the editing toolbar
        $id('live-sheet').classList.add('hidden');
        $id('chat-sheet').classList.add('hidden');
        showVoiceToolbar();
        return;
      }
      if (msg.toolCall && Array.isArray(msg.toolCall.functionCalls)) {
        const responses = [];
        for (const fc of msg.toolCall.functionCalls) {
          const args = fc.args || {};
          if (fc.name === 'focus_page_region') {
            if (String(args.source || 'primary') === 'supplementary') focusSupplementary(args);
            else drawFocus(args);
          }
          else if (fc.name === 'finish_page_lesson') {
            if (args.summary) addLine('ai', args.summary);
            setStatus('الصفحة خلصت ✅ · اسأل أو اطلب صفحة تانية');
          }
          else if (fc.name === 'resume_page_lesson') {
            setStatus('بيكمل الشرح من النقطة اللي وقف عندها…');
          }
          else if (fc.name === 'write_to_board') applyBoardAction(args);
          else if (fc.name === 'navigate_pdf_page') {
            const total = (window.engoPageCount && window.engoPageCount()) || 1;
            let n = currentPageNum();
            const t = String(args.target || 'next');
            if (t === 'next') n = Math.min(total, n + 1);
            else if (t === 'previous') n = Math.max(1, n - 1);
            else if (t === 'first') n = 1;
            else if (t === 'last') n = total;
            else if (t === 'number') n = Math.max(1, Math.min(total, parseInt(args.page_number, 10) || n));
            if (window.engoScrollToPage) window.engoScrollToPage(n);
          }
          responses.push({ id: fc.id, name: fc.name, response: { result: 'ok' } });
        }
        if (responses.length && ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
        }
      }
      const sc = msg.serverContent || {};
      if (sc.outputTranscription && sc.outputTranscription.text) addLine('ai', sc.outputTranscription.text);
      if (sc.inputTranscription && sc.inputTranscription.text) addLine('me', sc.inputTranscription.text);
      const parts = sc.modelTurn && sc.modelTurn.parts;
      if (parts) {
        for (const part of parts) {
          if (part.inlineData && part.inlineData.data) playAudio(part.inlineData.data);
        }
      }
      if (msg.error) {
        window.engoToast('خطأ: ' + (msg.error.message || 'Live API'));
        stop();
      }
    };
    ws.onerror = () => { window.engoToast('اتصال المدرّس اتقطع'); stop(); };
    ws.onclose = () => { const was = active; stop(); if (was) window.engoToast('الحصة خلصت'); };
  }

  async function startMic() {
    micCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    const src = micCtx.createMediaStreamSource(micStream);
    const sendChunk = f => {
      // PTT gate (Windows: microphone audio is not sent while the button is released)
      if (!ws || ws.readyState !== 1 || !pttDown || paused) return;
      ws.send(JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: b64encode(floatToPcm16(f)) }] } }));
    };
    const workletCode = `
      class Cap extends AudioWorkletProcessor {
        process(inputs) {
          const ch = inputs[0] && inputs[0][0];
          if (ch && ch.length) this.port.postMessage(ch.slice(0));
          return true;
        }
      }
      registerProcessor('cap', Cap);`;
    const blobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
    try {
      await micCtx.audioWorklet.addModule(blobUrl);
      workletNode = new AudioWorkletNode(micCtx, 'cap');
      workletNode.port.onmessage = e => sendChunk(e.data);
      src.connect(workletNode);
    } catch (e) {
      // no AudioWorklet (old iOS): fall back to ScriptProcessor
      const proc = micCtx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = e => sendChunk(e.inputBuffer.getChannelData(0));
      src.connect(proc);
      proc.connect(micCtx.destination);
      workletNode = proc;
    }
  }

  function playAudio(b64) {
    if (!playCtx) {
      playCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 24000 });
      playTime = 0;
    }
    const pcm = new Int16Array(b64decode(b64));
    const f = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
    const buf = playCtx.createBuffer(1, f.length, 24000);
    buf.getChannelData(0).set(f);
    const src = playCtx.createBufferSource();
    src.buffer = buf;
    src.connect(playCtx.destination);
    playTime = Math.max(playTime, playCtx.currentTime);
    src.start(playTime);
    playTime += buf.duration;
  }

  function togglePause() {
    if (!active) return;
    paused = !paused;
    if (paused) {
      if (playCtx) playCtx.suspend();
      setStatus('الشرح متوقف مؤقتًا · دوس استكمال للمتابعة');
    } else {
      if (playCtx) playCtx.resume();
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType: 'text/plain', data: b64encode(new TextEncoder().encode(RESUME_PROMPT)) }] } }));
      }
      setStatus('اتستأنف · بيعيد آخر نقطة وبيكمل الشرح');
    }
    setButtons();
  }

  function stop(closed) {
    active = false; paused = false; pttDown = false;
    if (ws) { try { ws.close(); } catch {} ws = null; }
    if (workletNode) { try { workletNode.disconnect(); } catch {} workletNode = null; }
    if (micCtx) { try { micCtx.close(); } catch {} micCtx = null; }
    if (playCtx) { try { playCtx.close(); } catch {} playCtx = null; }
    if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
    clearFocus();
    clearManual();
    setManualSelectMode(false);
    resetToolbars();
    setButtons();
    setStatus(READY_STATUS);
    if (!closed) $id('live-transcript').innerHTML = '';
  }

  function init() {
    $id('btn-live').onclick = openSheet;
    $id('live-close').onclick = closeSheet;
    $id('live-start').onclick = start;
    $id('live-stop').onclick = () => stop();
    $id('live-pause').onclick = togglePause;
    // PTT: hold to talk (pointer events cover touch + mouse) — both the sheet button and the toolbar button
    const wirePtt = (ptt) => {
      if (!ptt) return;
      ptt.addEventListener('pointerdown', e => { e.preventDefault(); if (!ptt.disabled) { pttDown = true; ptt.classList.add('down'); } });
      const pttUp = () => { pttDown = false; ptt.classList.remove('down'); };
      ptt.addEventListener('pointerup', pttUp);
      ptt.addEventListener('pointercancel', pttUp);
      ptt.addEventListener('pointerleave', pttUp);
    };
    wirePtt($id('live-ptt'));
    wirePtt($id('vt-ptt'));
    $id('live-supp-pick').onclick = () => $id('live-supp-input').click();
    $id('live-supp-input').addEventListener('change', async e => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        const buf = await f.arrayBuffer();
        const id = await window.engoAddPdf(f.name, buf);
        await setSupp(id, f.name);
        window.engoToast('اتربط "' + f.name + '" كملف إضافي للحصة');
      } catch (err) { window.engoToast('مشكلة في فتح الملف ده'); }
    });
    $id('live-supp-x').onclick = () => setSupp(null, null);
    $id('live-clear-focus').onclick = () => { clearFocus(); clearManual(); setStatus('اتمسح التحديد.'); };
    $id('live-manual-select').onclick = () => {
      const on = !manualSelecting;
      setManualSelectMode(on);
      if (on) beginManualDrag();
    };
    $id('live-board-save').onclick = () => saveBoard(true);
    $id('live-board-export').onclick = exportBoardsMd;
    $id('live-typed-send').onclick = sendTyped;
    $id('live-typed').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); sendTyped(); }
    });
    // voice toolbar: end call, switch between voice and editing toolbars, re-open the lesson sheet
    $id('vt-end').onclick = () => stop();
    $id('vt-switch').onclick = showEditToolbar;
    $id('btn-voice-switch').onclick = showVoiceToolbar;
    $id('vt-reopen').onclick = openSheet;
    document.addEventListener('visibilitychange', () => { if (document.hidden && active) stop(); });
  }
  window.addEventListener('DOMContentLoaded', init);
  return {};
})();
