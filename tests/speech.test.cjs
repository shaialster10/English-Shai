// Tests js/speech.js in Chromium against a scripted fake SpeechRecognition / speechSynthesis
// that reproduces Safari-style event sequences. Run: node tests/speech.test.cjs
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..');
const server = http.createServer((req, res) => {
  const f = path.join(root, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  const type = f.endsWith('.js') || f.endsWith('.mjs') ? 'text/javascript' : f.endsWith('.html') ? 'text/html' : 'application/octet-stream';
  res.writeHead(200, { 'content-type': type });
  fs.createReadStream(f).pipe(res);
});

// Runs in the page before any script: fake engines driven by window.__script.
const FAKES = () => {
  window.__script = [];
  window.__recCount = 0;
  class FakeRec {
    constructor() { this.n = ++window.__recCount; this.sc = window.__script.shift() || { events: [] }; this.timers = []; this.stopped = false; }
    start() {
      if (this.sc.throwOnStart) throw new Error('InvalidStateError');
      const at = (ms, fn) => this.timers.push(setTimeout(fn, ms));
      at(20, () => this.onstart && this.onstart());
      for (const ev of this.sc.events) {
        at(ev.t, () => {
          if (this.dead) return;
          if (ev.type === 'result') {
            const results = ev.results.map(([text, isFinal]) => Object.assign([{ transcript: text, confidence: 0.9 }], { isFinal }));
            this.onresult && this.onresult({ results, resultIndex: 0 });
          } else if (ev.type === 'error') { this.onerror && this.onerror({ error: ev.error }); }
          else if (ev.type === 'end') { this.dead = true; this.onend && this.onend(); }
          else if (ev.type === 'speechstart') { this.onspeechstart && this.onspeechstart(); }
        });
      }
    }
    stop() {
      if (this.stopped) return; this.stopped = true;
      if (this.sc.ignoreStop) return; // Safari sometimes never ends
      setTimeout(() => {
        if (this.dead) return;
        if (this.sc.finalOnStop) {
          const results = [Object.assign([{ transcript: this.sc.finalOnStop, confidence: 0.9 }], { isFinal: true })];
          this.onresult && this.onresult({ results, resultIndex: 0 });
        }
        this.dead = true; this.onend && this.onend();
      }, 120);
    }
    abort() { this.dead = true; this.timers.forEach(clearTimeout); }
  }
  window.webkitSpeechRecognition = FakeRec;
  window.SpeechRecognition = undefined;

  window.__tts = { mode: 'normal', spoken: [] };
  const synth = {
    speaking: false, pending: false, paused: false,
    getVoices: () => [
      { name: 'Samantha', lang: 'en-US', voiceURI: 'com.apple.voice.compact.en-US.Samantha', localService: true },
      { name: 'Aaron', lang: 'en-US', voiceURI: 'com.apple.voice.compact.en-US.Aaron', localService: true },
      { name: 'Albert', lang: 'en-US', voiceURI: 'com.apple.speech.synthesis.voice.Albert', localService: true },
      { name: 'Carmit', lang: 'he-IL', voiceURI: 'com.apple.voice.compact.he-IL.Carmit', localService: true },
    ],
    addEventListener() {},
    speak(u) {
      window.__tts.spoken.push({ text: u.text, lang: u.lang, voice: u.voice && u.voice.name, pitch: u.pitch });
      const m = window.__tts.mode;
      if (m === 'never-start') return;
      // Realistic length: ~60 ms per character. The audio is audible until audioUntil.
      const dur = 60 + u.text.length * 60;
      const startAt = Date.now() + 10;
      window.__tts.audioUntil = startAt + dur;
      setTimeout(() => { if (m !== 'flag-broken') this.speaking = true; u.onstart && u.onstart(); }, 10);
      if (m === 'early-onend') setTimeout(() => u.onend && u.onend(), 40); // "finished" right after starting
      setTimeout(() => { this.speaking = false; if (m !== 'no-onend' && m !== 'early-onend') u.onend && u.onend(); }, 10 + dur);
    },
    cancel() { this.speaking = false; window.__tts.cancels = (window.__tts.cancels || 0) + 1; },
    resume() {},
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
  window.SpeechSynthesisUtterance = function (text) { this.text = text; };
};

(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(FAKES);
  await page.goto(`http://localhost:${port}/index.html?nosw`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    const m = await import('/js/speech.js');
    window.__prerolls = 0;
    window.__speech = m.createSpeech(() => ({ rate: 1, speakDelayMs: 700 }), {
      preroll: (ms) => { window.__prerolls++; return new Promise((r) => setTimeout(r, ms)); },
    });
  });
  const run = (script, opts) => page.evaluate(async ([script, opts]) => {
    window.__script = script;
    window.__recCount = 0;
    const t0 = Date.now();
    const exp = opts.expectWord ? (alts) => alts.some((a) => a.toLowerCase().includes(opts.expectWord)) : undefined;
    let openedAt = 0;
    const p = window.__speech.listen({ lang: 'en', startTimeoutMs: opts.start || 3000, maxMs: 8000, endSilenceMs: opts.endSilence || 600, expect: exp, onOpen: () => { openedAt = Date.now(); } });
    if (opts.abortAt) setTimeout(() => window.__speech.abort(), opts.abortAt);
    const r = await p;
    return { ...r, elapsed: Date.now() - t0, recs: window.__recCount, onsetRel: r.onsetAt ? r.onsetAt - t0 : null, openRel: openedAt ? openedAt - t0 : null, openAtRel: r.openAt ? r.openAt - t0 : null };
  }, [script, opts]);

  let r;
  // 1. Interim results, then the speaker stops: we stop the recognizer after the end-silence.
  r = await run([{ events: [
    { t: 400, type: 'result', results: [['per', false]] },
    { t: 600, type: 'result', results: [['performance', false]] },
    { t: 800, type: 'result', results: [['performance bond', false]] },
  ], finalOnStop: 'performance bond' }], {});
  assert.equal(r.kind, 'speech'); assert.equal(r.alts[0], 'performance bond');
  assert.ok(r.elapsed >= 1350 && r.elapsed < 2500, 'stops ~end-silence after last result: ' + r.elapsed);
  assert.ok(r.onsetRel >= 0 && r.onsetRel < 400, 'onset compensates recognizer latency: ' + r.onsetRel);
  assert.ok(r.openRel != null && r.openRel < 200, 'onOpen fires when the recognizer starts: ' + r.openRel);
  assert.equal(r.openAtRel, r.openRel, 'openAt returned for response-time measurement');
  console.log('1 interim+stop OK', r.elapsed, 'ms, mic open at', r.openRel, 'ms');

  // 2. Recognizer ends by itself without speech ("no-speech"), second one hears the answer.
  r = await run([
    { events: [{ t: 500, type: 'error', error: 'no-speech' }, { t: 520, type: 'end' }] },
    { events: [{ t: 300, type: 'result', results: [['accrual', true]] }, { t: 350, type: 'end' }] },
  ], {});
  assert.equal(r.kind, 'speech'); assert.equal(r.alts[0], 'accrual'); assert.equal(r.recs, 2);
  console.log('2 restart after early end OK', r.elapsed, 'ms');

  // 3. Silence for the whole window.
  r = await run([{ events: [] }], { start: 1500 });
  assert.equal(r.kind, 'silence'); assert.ok(r.elapsed >= 1500 && r.elapsed < 2600, 'silence elapsed ' + r.elapsed);
  console.log('3 silence OK', r.elapsed, 'ms');

  // 4. Permission refused.
  r = await run([{ events: [{ t: 100, type: 'error', error: 'not-allowed' }, { t: 120, type: 'end' }] }], {});
  assert.equal(r.kind, 'error'); assert.equal(r.error, 'not-allowed');
  console.log('4 not-allowed OK');

  // 5. Abort (pause button / page hidden) while listening.
  r = await run([{ events: [] }], { start: 5000, abortAt: 400 });
  assert.equal(r.kind, 'aborted'); assert.ok(r.elapsed < 1000);
  console.log('5 abort OK', r.elapsed, 'ms');

  // 6. Early stop when the expected answer is already in the interim result.
  r = await run([{ events: [
    { t: 300, type: 'result', results: [['work in', false]] },
    { t: 500, type: 'result', results: [['work in progress', false]] },
    { t: 3000, type: 'result', results: [['work in progress and more', false]] },
  ] }], { expectWord: 'work in progress' });
  assert.equal(r.kind, 'speech'); assert.ok(r.elapsed < 800, 'early stop ' + r.elapsed);
  console.log('6 early match OK', r.elapsed, 'ms');

  // 7. Recognizer ignores stop() and never fires onend: fallback timer resolves.
  r = await run([{ events: [{ t: 300, type: 'result', results: [['skip', false]] }], ignoreStop: true }], {});
  assert.equal(r.kind, 'speech'); assert.equal(r.alts[0], 'skip'); assert.ok(r.elapsed < 2500, 'fallback ' + r.elapsed);
  console.log('7 missing onend OK', r.elapsed, 'ms');

  // 8. Results split across several result objects are joined.
  r = await run([{ events: [{ t: 300, type: 'result', results: [['deferred', true], [' revenue', false]] }, { t: 400, type: 'end' }] }], {});
  assert.equal(r.alts[0], 'deferred revenue');
  console.log('8 multi-result join OK');

  // 8b. iPhone Hebrew dictation adds an invisible RLM (U+200F): removed from what the app receives.
  r = await run([{ events: [{ t: 200, type: 'result', results: [['\u200Fחריגה בעלויות', true]] }, { t: 250, type: 'end' }] }], {});
  assert.equal(r.alts[0], 'חריגה בעלויות');
  console.log('8b RLM stripped OK');

  // 9. start() throws once (previous recognizer still closing): retried.
  r = await run([{ throwOnStart: true, events: [] }], { start: 1200 });
  assert.ok(['silence', 'error'].includes(r.kind));
  console.log('9 start throws ->', r.kind);

  // 10. TTS: voices, Hebrew/English routing, novelty voices avoided, missing onend handled.
  const tts = await page.evaluate(async () => {
    window.__tts.spoken = [];
    const t0 = Date.now();
    await window.__speech.say([{ t: 'איך אומרים: ערבות ביצוע?', lang: 'he' }, { t: 'Performance bond.', lang: 'en', v: 'a' }, { t: 'What does accrual mean?', lang: 'en', v: 'q' }]);
    const a = Date.now() - t0;
    window.__tts.mode = 'no-onend';
    const t1 = Date.now();
    await window.__speech.say([{ t: 'No onend here.', lang: 'en' }]);
    const b = Date.now() - t1;
    window.__tts.mode = 'never-start';
    const t2 = Date.now();
    await window.__speech.say([{ t: 'Stuck synth.', lang: 'en' }]);
    const c = Date.now() - t2;
    window.__tts.mode = 'normal';
    return { spoken: window.__tts.spoken, a, b, c };
  });
  assert.equal(tts.spoken[0].voice, 'Carmit');
  assert.equal(tts.spoken[1].voice, 'Aaron');
  assert.equal(tts.spoken[2].voice, 'Samantha');
  assert.ok(!tts.spoken.some((s) => s.voice === 'Albert'), 'novelty voice avoided');
  assert.ok(tts.b < 2500, 'missing onend recovered via the speaking flag: ' + tts.b);
  assert.ok(tts.c >= 4900 && tts.c < 7000, 'never-started utterance times out: ' + tts.c);
  console.log('10 TTS OK', tts.a, tts.b, tts.c);

  // 11. abort() during speech returns aborted.
  const ab = await page.evaluate(async () => {
    const p = window.__speech.say([{ t: 'A long sentence that keeps going for a while so we can interrupt it in the middle of speaking.', lang: 'en' }, { t: 'second', lang: 'en' }]);
    setTimeout(() => window.__speech.abort(), 60);
    return p;
  });
  assert.equal(ab.aborted, true);
  console.log('11 abort during speech OK');

  // 12. The mic opens promptly: a stuck Safari "speaking" flag must not delay it,
  //     but an utterance the app itself is still playing is allowed to finish.
  const w = await page.evaluate(async () => {
    await new Promise((r) => setTimeout(r, 1500)); // let timers from earlier fake utterances finish
    window.__script = [{ events: [{ t: 100, type: 'result', results: [['ok', true]] }, { t: 150, type: 'end' }] }];
    window.speechSynthesis.speaking = true; // stuck flag, nothing actually playing
    let opened = 0;
    const t0 = Date.now();
    await window.__speech.listen({ lang: 'en', startTimeoutMs: 2000, onOpen: () => { opened = Date.now() - t0; } });
    window.speechSynthesis.speaking = false;
    // now an utterance of our own still playing when listen() is called
    await new Promise((r) => setTimeout(r, 900));
    window.__tts.cancels = 0;
    window.__script = [{ events: [{ t: 100, type: 'result', results: [['ok', true]] }, { t: 150, type: 'end' }] }];
    window.__tts.spoken = [];
    const sp = window.__speech.say([{ t: 'x'.repeat(20), lang: 'en' }]); // fake duration ~1.3 s
    while (!window.__tts.spoken.length) await new Promise((r) => setTimeout(r, 10)); // sentence has started
    await new Promise((r) => setTimeout(r, 30));
    let opened2 = 0;
    const t1 = Date.now();
    await window.__speech.listen({ lang: 'en', startTimeoutMs: 2000, onOpen: () => { opened2 = Date.now() - t1; } });
    await sp;
    return { opened, opened2, cancels: window.__tts.cancels };
  });
  assert.ok(w.opened > 0 && w.opened < 300, 'stuck speaking flag does not delay the mic: ' + w.opened);
  assert.ok(w.opened2 >= 150, 'own utterance allowed to finish first: ' + w.opened2);
  assert.equal(w.cancels, 0, 'own utterance not cut');
  console.log('12 prompt mic open OK', w.opened, 'ms (stuck flag),', w.opened2, 'ms (own speech)');

  // 14. iPhone: the speaking flag never reads true. The sentence must still play to the end
  //     before the mic opens (this used to open the mic ~0.5 s into every sentence).
  const fb = await page.evaluate(async () => {
    await new Promise((r) => setTimeout(r, 300));
    window.__tts.mode = 'flag-broken';
    window.__script = [{ events: [{ t: 100, type: 'result', results: [['ok', true]] }, { t: 150, type: 'end' }] }];
    await window.__speech.say([{ t: 'What does accrual mean?', lang: 'en' }]);
    const sayDone = Date.now();
    let openAt = 0;
    await window.__speech.listen({ lang: 'he', startTimeoutMs: 2000, onOpen: () => { openAt = Date.now(); } });
    window.__tts.mode = 'normal';
    return { sayEarly: window.__tts.audioUntil - sayDone, micAfterAudio: openAt - window.__tts.audioUntil };
  });
  assert.ok(fb.sayEarly <= 30, 'say() waits for the end of the sentence: ended ' + fb.sayEarly + ' ms early');
  assert.ok(fb.micAfterAudio >= 300, 'mic opens only after the app stopped talking: ' + fb.micAfterAudio + ' ms after');
  console.log('14 broken speaking flag OK, mic opened', fb.micAfterAudio, 'ms after the app finished');

  // 15. "finished" event fires right after the start: not trusted before a minimum length.
  const eo = await page.evaluate(async () => {
    window.__tts.mode = 'early-onend';
    const text = 'Say it: performance bond.';
    const t0 = Date.now();
    await window.__speech.say([{ t: text, lang: 'en' }]);
    window.__tts.mode = 'normal';
    return { ms: Date.now() - t0, min: text.length * 45 };
  });
  assert.ok(eo.ms >= eo.min, 'early "end" not trusted: ' + eo.ms + ' < ' + eo.min);
  console.log('15 early end event OK', eo.ms, 'ms');

  // 13. After the mic closes: gap + silent pre-roll before the next sentence, only once.
  const g = await page.evaluate(async () => {
    window.__prerolls = 0;
    window.__tts.spoken = [];
    window.__script = [{ events: [{ t: 100, type: 'result', results: [['ok', true]] }, { t: 150, type: 'end' }] }];
    await window.__speech.listen({ lang: 'en', startTimeoutMs: 2000 });
    const t0 = Date.now();
    await window.__speech.say([{ t: 'Next question.', lang: 'en' }]);
    const first = Date.now() - t0;
    const p1 = window.__prerolls;
    await window.__speech.say([{ t: 'Right after.', lang: 'en' }]);
    return { first, p1, p2: window.__prerolls };
  });
  assert.equal(g.p1, 1, 'pre-roll after the mic');
  assert.equal(g.p2, 1, 'no pre-roll between consecutive sentences');
  assert.ok(g.first >= 900, 'gap (700) + pre-roll (250) before speaking: ' + g.first);
  console.log('13 gap + pre-roll OK', g.first, 'ms');

  assert.deepEqual(errors, []);
  await browser.close();
  server.close();
  console.log('speech tests OK');
})().catch((e) => { console.error(e); server.close(); process.exit(1); });
