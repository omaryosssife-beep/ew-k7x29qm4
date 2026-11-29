/* Engo Web — live voice tutor (v5, experimental): Gemini Live duplex audio */
'use strict';

const EngoLive = (() => {
  const $id = id => document.getElementById(id);
  let ws = null, micStream = null, micCtx = null, playCtx = null, playTime = 0, workletNode = null;
  let active = false;

  const DEFAULT_LIVE_MODEL = 'gemini-3.8-live'; // same id his desktop app uses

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

  async function start() {
    const key = await window.engoIdbGet('settings', 'key-gemini').then(r => r && r.value);
    if (!key) { window.engoToast('ضيف مفتاح Gemini من الإعدادات ⚙ الأول'); return; }
    if (active) return;

    // page context for the tutor
    let ctx = '';
    if (window.engoCurrentDoc()) {
      const p = parseInt(($id('page-indicator').textContent || '1').split('/')[0], 10) || 1;
      ctx = (await window.engoPageText(p)).slice(0, 8000);
    }
    const model = (await window.engoIdbGet('settings', 'model-gemini-live').then(r => r && r.value)) || DEFAULT_LIVE_MODEL;

    setBanner('بيتصل…');
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true } });
    } catch (e) {
      setBanner(null);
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
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } }
          },
          systemInstruction: { parts: [{ text:
            'أنت مدرّس Engo، بتشرح بالعربي المصري البسيط لطالب هندسة. اشرح باختصار واسأله أسئلة تتأكد إنه فاهم. ' +
            (ctx ? 'ده نص الصفحة اللي الطالب باصص عليها دلوقتي، استخدمها كمرجع:\n' + ctx : 'مفيش مستند مفتوح دلوقتي.')
          }] }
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
        active = true;
        setBanner('🔴 المدرّس سامعك — اتكلم');
        startMic();
        return;
      }
      const parts = msg.serverContent && msg.serverContent.modelTurn && msg.serverContent.modelTurn.parts;
      if (parts) {
        for (const p of parts) {
          if (p.inlineData && p.inlineData.data) playAudio(p.inlineData.data);
        }
      }
      if (msg.error) {
        window.engoToast('خطأ: ' + (msg.error.message || 'Live API'));
        stop();
      }
    };
    ws.onerror = () => { window.engoToast('اتصال المدرّس اتقطع'); stop(); };
    ws.onclose = () => { if (active) { window.engoToast('الدرس خلص'); } stop(); };
  }

  async function startMic() {
    micCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    const src = micCtx.createMediaStreamSource(micStream);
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
      workletNode.port.onmessage = e => {
        if (!ws || ws.readyState !== 1) return;
        ws.send(JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: b64encode(floatToPcm16(e.data)) }] } }));
      };
      src.connect(workletNode);
    } catch (e) {
      // no AudioWorklet (old iOS): fall back to ScriptProcessor
      const proc = micCtx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = e => {
        if (!ws || ws.readyState !== 1) return;
        ws.send(JSON.stringify({ realtimeInput: { mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: b64encode(floatToPcm16(e.inputBuffer.getChannelData(0))) }] } }));
      };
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

  function stop() {
    active = false;
    if (ws) { try { ws.close(); } catch {} ws = null; }
    if (workletNode) { try { workletNode.disconnect(); } catch {} workletNode = null; }
    if (micCtx) { try { micCtx.close(); } catch {} micCtx = null; }
    if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
    setBanner(null);
  }

  function setBanner(text) {
    const b = $id('live-banner');
    if (!text) { b.classList.add('hidden'); return; }
    b.textContent = text;
    b.classList.remove('hidden');
  }

  function init() {
    $id('btn-live').onclick = () => (active ? stop() : start());
    document.addEventListener('visibilitychange', () => { if (document.hidden && active) stop(); });
  }
  window.addEventListener('DOMContentLoaded', init);
  return {};
})();
