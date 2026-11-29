/* Engo Web — AI chat + translation (v3). Keys live on the device only (IndexedDB). */
'use strict';

const EngoAI = (() => {
  const $id = id => document.getElementById(id);

  const PROVIDERS = {
    gemini:   { label: 'Google Gemini', model: 'gemini-3.8-flash', keyUrl: 'https://aistudio.google.com/app/apikey' },
    openai:   { label: 'Chat GPT',      model: 'gpt-4.1',          keyUrl: 'https://platform.openai.com/api-keys' },
    claude:   { label: 'Claude',        model: 'claude-sonnet-4-5', keyUrl: 'https://platform.claude.com/settings/keys' },
    deepseek: { label: 'DeepSeek',      model: 'deepseek-chat',    keyUrl: 'https://platform.deepseek.com/api_keys' }
  };
  const TRANSLATE_MODEL = 'gemini-3.5-flash-lite';

  const SYSTEM_PROMPT =
    "You are Engo AI, an accurate study assistant inside a PDF reader. Use the supplied PDF page text " +
    "and page image as primary evidence. Answer in the user's language, usually Arabic if they write Arabic. " +
    "For math/engineering problems, explain steps and units. If a scan or handwriting is unclear, say what " +
    "cannot be read instead of inventing it. Be direct and concise by default; add detail only when the user " +
    "asks for it. Use clean Markdown only when it improves clarity.";

  /* ---------- settings ---------- */
  async function getSetting(key) {
    const r = await window.engoIdbGet('settings', key);
    return r ? r.value : null;
  }
  async function setSetting(key, value) {
    await window.engoIdbPut('settings', { key, value });
  }

  /* ---------- provider calls ---------- */
  async function callGemini(model, key, system, userText, imageB64) {
    const parts = [{ text: userText }];
    if (imageB64) parts.push({ inline_data: { mime_type: 'image/jpeg', data: imageB64 } });
    const body = {
      system_instruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts }]
    };
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error && j.error.message || 'Gemini error ' + r.status);
    return (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
  }
  async function callOpenAI(model, key, system, userText, imageB64, baseUrl) {
    const content = imageB64
      ? [{ type: 'text', text: userText }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + imageB64 } }]
      : userText;
    const r = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content }] })
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error && j.error.message || 'API error ' + r.status);
    return (j.choices?.[0]?.message?.content || '').trim();
  }
  async function callClaude(model, key, system, userText, imageB64) {
    const content = [{ type: 'text', text: userText }];
    if (imageB64) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageB64 } });
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({ model, max_tokens: 2048, system, messages: [{ role: 'user', content }] })
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error && j.error.message || 'Claude error ' + r.status);
    return (j.content || []).map(b => b.text || '').join('').trim();
  }
  async function callProvider(provider, userText, imageB64, systemOverride) {
    const key = await getSetting('key-' + provider);
    if (!key) throw new Error('مفيش مفتاح ' + PROVIDERS[provider].label + ' — ضيفه من الإعدادات ⚙');
    const model = (await getSetting('model-' + provider)) || PROVIDERS[provider].model;
    const system = systemOverride || SYSTEM_PROMPT;
    if (provider === 'gemini') return callGemini(model, key, system, userText, imageB64);
    if (provider === 'claude') return callClaude(model, key, system, userText, imageB64);
    if (provider === 'deepseek') return callOpenAI(model, key, system, userText, imageB64, 'https://api.deepseek.com/chat/completions');
    return callOpenAI(model, key, system, userText, imageB64, 'https://api.openai.com/v1/chat/completions');
  }

  /* ---------- helpers ---------- */
  function esc(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function mdLite(s) {
    return esc(s)
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/^### (.*)$/gm, '<b>$1</b>')
      .replace(/^## (.*)$/gm, '<b>$1</b>')
      .replace(/^- (.*)$/gm, '• $1')
      .replace(/\n/g, '<br>');
  }
  function currentPage() {
    const t = ($id('page-indicator').textContent || '1').split('/')[0].trim();
    return parseInt(t, 10) || 1;
  }

  /* ---------- chat ---------- */
  let history = [];   // {role:'user'|'ai', text}
  let chatDocId = null;

  async function openChat() {
    if (!window.engoCurrentDoc()) { window.engoToast('افتح ملف الأول'); return; }
    const docId = window.engoCurrentDoc().id;
    if (chatDocId !== docId) {
      chatDocId = docId;
      history = (await window.engoIdbGet('chats', docId))?.messages || [];
    }
    renderChat();
    const saved = (await getSetting('provider')) || 'gemini';
    $id('chat-provider').value = saved;
    $id('chat-sheet').classList.remove('hidden');
  }
  function closeChat() { $id('chat-sheet').classList.add('hidden'); }

  function renderChat() {
    const box = $id('chat-messages');
    box.innerHTML = '';
    if (!history.length) {
      box.innerHTML = '<div class="chat-empty">اسأل أي حاجة عن الصفحة اللي قدامك، أو استخدم الأزرار الجاهزة تحت</div>';
    }
    for (const m of history) {
      const d = document.createElement('div');
      d.className = 'chat-msg ' + (m.role === 'user' ? 'me' : 'ai');
      d.innerHTML = mdLite(m.text);
      box.appendChild(d);
    }
    box.scrollTop = box.scrollHeight;
  }
  async function persistChat() {
    await window.engoIdbPut('chats', { key: chatDocId, messages: history.slice(-60) });
  }

  async function ask(question, opts = {}) {
    const provider = $id('chat-provider').value;
    await setSetting('provider', provider);
    history.push({ role: 'user', text: question });
    renderChat();
    const thinking = document.createElement('div');
    thinking.className = 'chat-msg ai thinking';
    thinking.textContent = '…';
    $id('chat-messages').appendChild(thinking);

    try {
      const p = currentPage();
      let ctx = '';
      if (!opts.noContext) {
        ctx = await window.engoPageText(p);
        if (ctx.length > 12000) ctx = ctx.slice(0, 12000) + ' …';
      }
      let imageB64 = null;
      if ($id('chat-attach-img').checked) {
        imageB64 = await window.engoPageImage(p);
      }
      const recent = history.slice(-8, -1)
        .map(m => (m.role === 'user' ? 'المستخدم: ' : 'المساعد: ') + m.text).join('\n');
      const userText =
        (ctx ? `[نص الصفحة ${p} من المستند "${window.engoCurrentDoc().name}"]\n${ctx}\n\n` : '') +
        (recent ? '[آخر المحادثة]\n' + recent + '\n\n' : '') +
        '[السؤال]\n' + question;
      const answer = await callProvider(provider, userText, imageB64);
      history.push({ role: 'ai', text: answer || '(رد فاضي)' });
    } catch (e) {
      history.push({ role: 'ai', text: '⚠ ' + (e.message || e) });
    }
    await persistChat();
    renderChat();
  }

  async function translatePage() {
    const provider = 'gemini';
    const key = await getSetting('key-gemini');
    if (!key) {
      history.push({ role: 'ai', text: '⚠ الترجمة بتستخدم Gemini — ضيف مفتاحه من الإعدادات ⚙' });
      renderChat();
      return;
    }
    const p = currentPage();
    history.push({ role: 'user', text: 'ترجمة الصفحة ' + p });
    renderChat();
    try {
      const text = await window.engoPageText(p);
      if (!text.trim()) throw new Error('الصفحة دي مفيهاش نص قابل للقراءة (غالبًا صورة ماسح)');
      const model = (await getSetting('model-gemini-translate')) || TRANSLATE_MODEL;
      const out = await callGemini(model, key,
        'You are a precise translator for study documents.',
        'Translate the following page text to Arabic. If it is already Arabic, translate it to English. ' +
        'Keep formulas, numbers and technical terms intact.\n\n' + text.slice(0, 12000), null);
      history.push({ role: 'ai', text: out });
    } catch (e) {
      history.push({ role: 'ai', text: '⚠ ' + (e.message || e) });
    }
    await persistChat();
    renderChat();
  }

  /* ---------- settings sheet ---------- */
  async function openSettings() {
    for (const p of Object.keys(PROVIDERS)) {
      $id('key-' + p).value = (await getSetting('key-' + p)) || '';
    }
    $id('settings-sheet').classList.remove('hidden');
  }
  async function saveSettings() {
    for (const p of Object.keys(PROVIDERS)) {
      const v = $id('key-' + p).value.trim();
      if (v) await setSetting('key-' + p, v);
    }
    $id('settings-sheet').classList.add('hidden');
    window.engoToast('اتحفظت الإعدادات');
  }

  function init() {
    $id('btn-chat').onclick = () => {
      if (window.engoCurrentDoc()) openChat();
      else window.engoToast('افتح ملف الأول');
    };
    $id('chat-close').onclick = closeChat;
    $id('chat-send').onclick = () => {
      const q = $id('chat-input').value.trim();
      if (!q) return;
      $id('chat-input').value = '';
      ask(q);
    };
    $id('chat-input').addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $id('chat-send').click(); }
    });
    $id('btn-translate-page').onclick = translatePage;
    $id('btn-summarize-page').onclick = () => ask('لخّص الصفحة دي في نقاط قصيرة', {});
    $id('chat-settings').onclick = openSettings;
    $id('settings-close').onclick = () => $id('settings-sheet').classList.add('hidden');
    $id('settings-save').onclick = saveSettings;
    $id('chat-clear').onclick = async () => {
      history = [];
      await persistChat();
      renderChat();
    };
  }

  window.addEventListener('DOMContentLoaded', init);
  return { call: callProvider };
})();
window.engoAI = EngoAI;
