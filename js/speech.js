// Browser speech for iPhone Safari: speechSynthesis (TTS) + webkitSpeechRecognition (ASR).
// Half-duplex on purpose: the microphone is never open while the app is speaking.

const NOVELTY = /albert|bad news|bahh|bells|boing|bubbles|cellos|good news|jester|organ|superstar|trinoids|whisper|wobble|zarvox|\bfred\b|junior|kathy|ralph|grandma|grandpa|eddy|\bflo\b|reed|rocko|sandy|shelley/i;
const PREF_Q = ['Samantha', 'Ava', 'Allison', 'Susan', 'Zoe', 'Nicky', 'Joelle', 'Noelle'];
const PREF_A = ['Aaron', 'Evan', 'Nathan', 'Tom', 'Alex', 'Reed'];
const RESULT_LATENCY_MS = 500; // first ASR result arrives ~0.5 s after the learner starts speaking
const DEFAULT_GAP_AFTER_MIC_MS = 700; // let the audio route switch back from the mic before speaking
const PREROLL_MS = 250; // silent audio first, so the start of the sentence is not swallowed
const OPEN_FALLBACK_MS = 500; // if Safari never reports that the mic is open
const TAIL_GUARD_MS = 350; // after the app's own speech ends, before the mic opens

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function speechSupport() {
  return {
    tts: 'speechSynthesis' in window,
    asr: !!(window.SpeechRecognition || window.webkitSpeechRecognition),
  };
}

/**
 * @param {Function} getSettings
 * @param {{preroll?: (ms:number) => Promise<void>, cue?: () => number}} hooks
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
  // Diagnostics: a timeline of speech events, so problems on the real iPhone can be seen afterwards.
  const diagBuf = [];
  const D = (type, detail) => {
    diagBuf.push([Date.now(), type, detail]);
    if (diagBuf.length > 1500) diagBuf.splice(0, diagBuf.length - 1500);
  };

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
      let startedAt = 0;
      let sawSpeaking = false; // the speaking flag has been seen true for THIS utterance
      let idleSince = 0;
      let endedEarlyTimer = null;
      const t0 = Date.now();
      const len = seg.t.length;
      // No sentence is shorter than this (fast speech is ~15 characters a second): an "end" that arrives
      // sooner is not trusted, because opening the mic while the app still talks makes it hear itself.
      const minMs = Math.max(400, (len * 45) / u.rate);
      const est = 3000 + (len * 110) / u.rate;
      const finish = (why) => {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(endedEarlyTimer);
        keep.delete(u);
        lastOutputAt = Date.now();
        if (current && current.u === u) current = null;
        if (why === 'cancel' || why === 'timeout') { try { synth.cancel(); } catch { /* ignore */ } }
        D('tts-done', { why, ms: Date.now() - t0, startMs: startedAt ? startedAt - t0 : null, sawSpeaking, len });
        resolve(why);
      };
      const endNoEarlierThanMin = (why) => {
        const from = startedAt || t0;
        const wait = from + minMs - Date.now();
        if (wait <= 0) return finish(why);
        D('tts-end-early', { why, waitMs: Math.round(wait) });
        clearTimeout(endedEarlyTimer);
        endedEarlyTimer = setTimeout(() => finish(why), wait);
      };
      u.onstart = () => { if (!startedAt) startedAt = Date.now(); D('tts-start', { ms: startedAt - t0 }); };
      u.onend = () => { D('tts-onend', { ms: Date.now() - t0 }); endNoEarlierThanMin('end'); };
      u.onerror = (e) => {
        D('tts-error', { error: e && e.error });
        if (myGen !== gen) return finish('cancel');
        endNoEarlierThanMin('end');
      };
      // Backups, because Safari sometimes never fires onend:
      // - the speaking flag, but only if it has actually been seen true for this utterance after it started
      //   (on some iPhones it reads false the whole time, which used to end every sentence after 0.4 s);
      // - a hard timeout based on the sentence length.
      const poll = setInterval(() => {
        if (myGen !== gen) return finish('cancel');
        const now = Date.now();
        const speaking = synth.speaking || synth.pending;
        if (startedAt && speaking) { sawSpeaking = true; idleSince = 0; }
        else if (sawSpeaking && !speaking) {
          if (!idleSince) idleSince = now;
          else if (now - idleSince > 700) endNoEarlierThanMin('idle');
        }
        if (!startedAt && !speaking && now - t0 > 5000) finish('timeout');
        if (now - t0 > est + 4000) finish('timeout');
      }, 150);
      current = { u, cancel: () => finish('cancel') };
      if (synth.paused) synth.resume();
      D('tts-speak', { lang: seg.lang, text: seg.t.slice(0, 60), speakingBefore: !!synth.speaking });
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
        D('asr-done', { why, ms: Date.now() - tStart, text: alts[0] || '', err });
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
      const open = () => { if (opened || done) return; opened = true; D('mic-open', { ms: Date.now() - tStart }); onOpen && onOpen(); };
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
            // Drop invisible direction marks (iPhone Hebrew dictation adds U+200F).
            const tx = a && a.transcript ? a.transcript.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\u061C\uFEFF]/g, '').trim() : '';
            if (tx) s += (s ? ' ' : '') + tx;
          }
          s = s.trim();
          if (s && !out.includes(s)) out.push(s);
        }
        if (!out.length) return;
        const now = Date.now();
        D('asr-result', { ms: now - tStart, text: out[0], final: !!(e.results[e.results.length - 1] || {}).isFinal });
        if (!firstResultAt) firstResultAt = now;
        if (out[0] !== lastText) { lastText = out[0]; lastChangeAt = now; }
        alts = out;
        if (expect && expect(alts)) finish('early');
      };
      rec.onerror = (e) => { err = (e && e.error) || 'unknown'; D('asr-error', { error: err, ms: Date.now() - tStart }); };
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
  async function listen({ lang, startTimeoutMs = 7000, maxMs = 15000, endSilenceMs = 1100, expect, onOpen, cue }) {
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
    // Let the last of our own audio die away (speaker / Bluetooth latency) so the mic doesn't hear it.
    const tail = lastOutputAt + TAIL_GUARD_MS - Date.now();
    if (tail > 0) await sleep(tail);
    if (myGen !== gen) return { kind: 'aborted' };
    // "Your turn" tone, then the mic opens right away (the tone ends before recording starts).
    if (cue && hooks.cue) {
      const ms = hooks.cue();
      if (ms) await sleep(Math.min(ms, 200));
      if (myGen !== gen) return { kind: 'aborted' };
    }
    D('listen', { lang, cue: !!cue });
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

  /** Speech timeline for troubleshooting (copied from the home screen). */
  function diag() {
    return diagBuf.slice();
  }

  return { say, listen, abort, unlock, holdFor, markMicClosed, listVoices, refreshVoices, diag, note: D };
}
