// Browser speech for iPhone Safari: speechSynthesis (TTS) + webkitSpeechRecognition (ASR).
// Half-duplex on purpose: the microphone is never open while the app is speaking.

const NOVELTY = /albert|bad news|bahh|bells|boing|bubbles|cellos|good news|jester|organ|superstar|trinoids|whisper|wobble|zarvox|\bfred\b|junior|kathy|ralph|grandma|grandpa|eddy|\bflo\b|reed|rocko|sandy|shelley/i;
const PREF_Q = ['Samantha', 'Ava', 'Allison', 'Susan', 'Zoe', 'Nicky', 'Joelle', 'Noelle'];
const PREF_A = ['Aaron', 'Evan', 'Nathan', 'Tom', 'Alex', 'Reed'];
const RESULT_LATENCY_MS = 500; // first ASR result arrives ~0.5 s after the learner starts speaking
const DEFAULT_GAP_AFTER_MIC_MS = 700; // let the audio route switch back from the mic before speaking
const PREROLL_MS = 250; // silent audio first, so the start of the sentence is not swallowed
const OPEN_FALLBACK_MS = 500; // if Safari never reports that the mic is open

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function speechSupport() {
  return {
    tts: 'speechSynthesis' in window,
    asr: !!(window.SpeechRecognition || window.webkitSpeechRecognition),
  };
}

/**
 * @param {Function} getSettings
 * @param {{preroll?: (ms:number) => Promise<void>}} hooks
 */
export function createSpeech(getSettings, hooks = {}) {
  const synth = window.speechSynthesis;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const keep = new Set(); // iOS can garbage-collect utterances before onend fires
  let voices = [];
  let gen = 0; // bumps on abort(); stale say/listen calls stop
  let current = null;
  let quietUntil = 0;
  let lastOutputAt = 0; // when audio last played (speech or tone)
  let lastMicEndAt = 0; // when the microphone was last closed

  function refreshVoices() {
    voices = synth ? synth.getVoices() : [];
    return voices;
  }
  refreshVoices();
  if (synth) {
    if (synth.addEventListener) synth.addEventListener('voiceschanged', refreshVoices);
    else synth.onvoiceschanged = refreshVoices;
  }

  const quality = (v) => (/premium/i.test(v.name + v.voiceURI) ? 3 : 0) + (/enhanced/i.test(v.name + v.voiceURI) ? 2 : 0);
  const enVoices = () => voices.filter((v) => /^en[-_]US/i.test(v.lang) && !NOVELTY.test(v.name));
  const heVoices = () => voices.filter((v) => /^(he|iw)/i.test(v.lang));
  const byURI = (uri) => (uri ? voices.find((v) => v.voiceURI === uri) : null);

  function pick(list, prefs, avoid) {
    const cands = list.filter((v) => !avoid || v.voiceURI !== avoid.voiceURI);
    if (!cands.length) return list[0] || null;
    const rank = (v) => {
      const i = prefs.findIndex((p) => v.name.toLowerCase().includes(p.toLowerCase()));
      return (i < 0 ? 50 : i) - quality(v) * 10;
    };
    return [...cands].sort((a, b) => rank(a) - rank(b))[0];
  }

  function resolveVoices() {
    if (!voices.length) refreshVoices();
    const s = getSettings();
    const en = enVoices();
    const q = byURI(s.voiceQ) || pick(en, PREF_Q);
    const a = byURI(s.voiceA) || pick(en, PREF_A, q);
    const h = byURI(s.voiceHe) || pick(heVoices(), ['Carmit']);
    return { q, a, he: h };
  }

  function speakOne(seg, myGen) {
    return new Promise((resolve) => {
      if (myGen !== gen) return resolve('cancel');
      const s = getSettings();
      const V = resolveVoices();
      const u = new SpeechSynthesisUtterance(seg.t);
      const v = seg.lang === 'he' ? V.he : seg.v === 'a' ? V.a : V.q;
      u.lang = seg.lang === 'he' ? 'he-IL' : 'en-US';
      if (v) u.voice = v;
      u.rate = Math.min(1.4, Math.max(0.6, (s.rate || 1) * (seg.rate || 1)));
      // Question and model answer should sound different; if only one English voice exists, change pitch.
      u.pitch = seg.lang === 'en' && seg.v === 'a' && (!V.a || V.a === V.q) ? 0.8 : 1;
      u.volume = 1;
      keep.add(u);
      let done = false;
      let started = false;
      let idleSince = 0;
      const t0 = Date.now();
      const est = 3000 + (seg.t.length * 110) / u.rate;
      const finish = (why) => {
        if (done) return;
        done = true;
        clearInterval(poll);
        keep.delete(u);
        lastOutputAt = Date.now();
        if (current && current.u === u) current = null;
        if (why === 'cancel' || why === 'timeout') { try { synth.cancel(); } catch { /* ignore */ } }
        resolve(why);
      };
      u.onstart = () => { started = true; };
      u.onend = () => finish('end');
      u.onerror = (e) => finish(e && (e.error === 'interrupted' || e.error === 'canceled') && myGen !== gen ? 'cancel' : 'end');
      // Safari sometimes never fires onend: watch synth.speaking as a backup, and a hard timeout.
      const poll = setInterval(() => {
        if (myGen !== gen) return finish('cancel');
        const now = Date.now();
        if ((synth.speaking || synth.pending) && (started || now - t0 > 300)) { started = true; idleSince = 0; }
        else if (started) {
          if (!idleSince) idleSince = now;
          else if (now - idleSince > 400) finish('end');
        }
        if (!started && now - t0 > 5000) finish('timeout');
        if (now - t0 > est + 4000) finish('timeout');
      }, 150);
      current = { u, cancel: () => finish('cancel') };
      if (synth.paused) synth.resume();
      synth.speak(u);
    });
  }

  async function say(segs) {
    const myGen = gen;
    const wait = quietUntil - Date.now();
    if (wait > 0) await sleep(wait);
    if (myGen !== gen) return { aborted: true };
    // After the mic, or after a quiet spell (Bluetooth goes idle), wake the audio route with silence first.
    if (hooks.preroll && (lastMicEndAt > lastOutputAt || Date.now() - lastOutputAt > 1500)) {
      await hooks.preroll(PREROLL_MS);
      lastOutputAt = Date.now();
      if (myGen !== gen) return { aborted: true };
    }
    for (const seg of segs) {
      if (!seg || !seg.t || !String(seg.t).trim()) continue;
      const r = await speakOne(seg, myGen);
      if (r === 'cancel' || myGen !== gen) return { aborted: true };
    }
    return { aborted: false };
  }

  /** Must be called synchronously inside the Start tap: iOS only allows speech after a user gesture. */
  function unlock(text) {
    if (!synth) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const end = () => { if (done) return; done = true; lastOutputAt = Date.now(); resolve(); };
      try {
        synth.cancel();
        const u = new SpeechSynthesisUtterance(text || '');
        u.lang = 'he-IL';
        const V = resolveVoices();
        if (V.he) u.voice = V.he;
        keep.add(u);
        u.onend = u.onerror = () => { keep.delete(u); end(); };
        synth.speak(u);
        setTimeout(end, text ? 3000 : 300);
      } catch { end(); }
    });
  }

  function round({ lang, startTimeoutMs, maxMs, endSilenceMs, expect, myGen, onOpen }) {
    return new Promise((resolve) => {
      let rec;
      try { rec = new SR(); } catch { return resolve({ kind: 'error', error: 'start-failed' }); }
      rec.lang = lang === 'he' ? 'he-IL' : 'en-US';
      rec.continuous = false;
      rec.interimResults = true;
      rec.maxAlternatives = 3;
      const tStart = Date.now();
      let firstResultAt = 0;
      let speechStartAt = 0;
      let lastChangeAt = 0;
      let lastText = '';
      let alts = [];
      let err = null;
      let stopping = false;
      let done = false;
      let stopFallback = null;
      const finish = (why) => {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(stopFallback);
        clearTimeout(openFallback);
        if (current && current.rec === rec) current = null;
        try { rec.onresult = null; rec.onerror = null; rec.onend = null; rec.abort(); } catch { /* ignore */ }
        if (why === 'aborted') return resolve({ kind: 'aborted' });
        if (alts.length && alts[0]) {
          return resolve({
            kind: 'speech',
            alts,
            onsetAt: Math.max(tStart, firstResultAt - RESULT_LATENCY_MS),
            raw: { firstResultMs: firstResultAt - tStart, speechStartMs: speechStartAt ? speechStartAt - tStart : null, lang: rec.lang },
          });
        }
        if (err && err !== 'no-speech' && err !== 'aborted') return resolve({ kind: 'error', error: err });
        if (Date.now() - tStart < startTimeoutMs - 400) return resolve({ kind: 'early-end' });
        return resolve({ kind: 'silence' });
      };
      const stop = () => {
        if (stopping) return;
        stopping = true;
        try { rec.stop(); } catch { /* ignore */ }
        stopFallback = setTimeout(() => finish('end'), 700);
      };
      let opened = false;
      const open = () => { if (opened || done) return; opened = true; onOpen && onOpen(); };
      rec.onstart = open;
      rec.onaudiostart = open;
      rec.onspeechstart = () => { if (!speechStartAt) speechStartAt = Date.now(); };
      rec.onresult = (e) => {
        const out = [];
        let nAlt = 1;
        for (let i = 0; i < e.results.length; i++) nAlt = Math.max(nAlt, e.results[i].length);
        for (let k = 0; k < nAlt; k++) {
          let s = '';
          for (let i = 0; i < e.results.length; i++) {
            const r = e.results[i];
            const a = r[k] || r[0];
            if (a && a.transcript) s += (s ? ' ' : '') + a.transcript.trim();
          }
          s = s.trim();
          if (s && !out.includes(s)) out.push(s);
        }
        if (!out.length) return;
        const now = Date.now();
        if (!firstResultAt) firstResultAt = now;
        if (out[0] !== lastText) { lastText = out[0]; lastChangeAt = now; }
        alts = out;
        if (expect && expect(alts)) finish('early');
      };
      rec.onerror = (e) => { err = (e && e.error) || 'unknown'; };
      rec.onend = () => finish('end');
      const poll = setInterval(() => {
        if (myGen !== gen) return finish('aborted');
        const now = Date.now();
        if (!firstResultAt && now - tStart > startTimeoutMs) stop();
        else if (firstResultAt && now - lastChangeAt > endSilenceMs) stop();
        else if (now - tStart > maxMs) stop();
      }, 100);
      current = { rec, cancel: () => finish('aborted') };
      const openFallback = setTimeout(open, OPEN_FALLBACK_MS);
      try {
        rec.start();
      } catch {
        setTimeout(() => {
          try { rec.start(); } catch { err = 'start-failed'; finish('end'); }
        }, 300);
      }
    });
  }

  /**
   * Listen for one short answer.
   * @returns {Promise<{kind:'speech', alts:string[], onsetAt:number, raw:object}|{kind:'silence'}|{kind:'error', error:string}|{kind:'aborted'}>}
   */
  async function listen({ lang, startTimeoutMs = 7000, maxMs = 15000, endSilenceMs = 1100, expect, onOpen }) {
    if (!SR) return { kind: 'error', error: 'unsupported' };
    const myGen = gen;
    // Open the mic as soon as our own sentence is over. Only wait for an utterance WE started
    // (Safari's speechSynthesis.speaking flag can stay true after the audio ends, which used to
    // delay the mic by seconds and cut off the start of the answer).
    for (let w = 0; current && current.u && w < 15; w++) {
      await sleep(100);
      if (myGen !== gen) return { kind: 'aborted' };
    }
    if (current && current.u) current.cancel();
    const t0 = Date.now();
    let openAt = 0;
    const opened = () => { if (!openAt) { openAt = Date.now(); onOpen && onOpen(); } };
    let res = null;
    // The recognizer may stop by itself after a short silence: restart it until the window closes.
    for (let i = 0; i < 8; i++) {
      const left = startTimeoutMs - (Date.now() - t0);
      if (left < 500) break;
      const r = await round({ lang, startTimeoutMs: left, maxMs, endSilenceMs, expect, myGen, onOpen: opened });
      if (r.kind !== 'early-end') { res = r; break; }
      await sleep(150);
      if (myGen !== gen) { res = { kind: 'aborted' }; break; }
    }
    markMicClosed();
    res = res || { kind: 'silence' };
    if (openAt) res.openAt = openAt;
    return res;
  }

  /** The mic was just used (recognition or the permission check): wait before speaking. */
  function markMicClosed() {
    lastMicEndAt = Date.now();
    const gap = Number(getSettings().speakDelayMs) || DEFAULT_GAP_AFTER_MIC_MS;
    quietUntil = Math.max(quietUntil, lastMicEndAt + gap);
  }

  function abort() {
    gen++;
    if (current) current.cancel();
    try { synth && synth.cancel(); } catch { /* ignore */ }
  }

  /** Keep TTS quiet for a moment (e.g. while a feedback tone plays). */
  function holdFor(ms) {
    quietUntil = Math.max(quietUntil, Date.now() + ms);
    lastOutputAt = Math.max(lastOutputAt, Date.now() + ms);
  }

  function listVoices() {
    refreshVoices();
    return { en: enVoices(), he: heVoices(), chosen: resolveVoices() };
  }

  return { say, listen, abort, unlock, holdFor, markMicClosed, listVoices, refreshVoices };
}
