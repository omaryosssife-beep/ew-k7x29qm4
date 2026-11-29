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
        page: { type: 'INTEGER', description: 'One-based page number within the PDF.' },
        box: { type: 'ARRAY', items: { type: 'NUMBER' }, description: 'Normalized [x,y,width,height] rectangle, each value from 0 to 1.' },
        label: { type: 'STRING', description: 'Short description of the exact content in the region, preferably the actual wording or specific item name.' },
        kind: { type: 'STRING', enum: ['text', 'handwriting', 'equation', 'problem', 'solution', 'table', 'diagram', 'chart', 'photo', 'image', 'figure', 'graph', 'plot', 'drawing', 'other'], description: 'Semantic item type. Handwritten text belongs to handwriting; a hand-drawn chart or sketch belongs to diagram/chart.' },
        user_requested_target: { type: 'BOOLEAN', description: 'True when responding to a specific learner request to explain/focus a named or non-next item; this allows jumping to it.' }
      },
      required: ['page', 'box', 'label', 'kind', 'user_requested_target']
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
    wrap.appendChild(d);
    focusEl = d;
    wrap.scrollIntoView({ behavior: 'smooth', block: 'center' });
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

  function systemInstruction(dialect, detail, teacherNotes, pageNum, pageText) {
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
      "CURRENT PAGE: page " + pageNum + " of the open PDF. Its extracted text follows (the page image is also supplied; use both):\n" + (pageText || "[No selectable text on this page; rely on the page image.]")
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
    const pageText = (await window.engoPageText(p)).slice(0, 8000);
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
          systemInstruction: { parts: [{ text: systemInstruction(dialect, detail, teacherNotes, p, pageText) }] },
          tools: [{ functionDeclarations: [FOCUS_TOOL] }]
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
        ws.send(JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType: 'text/plain', data: b64encode(new TextEncoder().encode(START_PROMPT)) }] } }));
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
          if (fc.name === 'focus_page_region') drawFocus(fc.args || {});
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
