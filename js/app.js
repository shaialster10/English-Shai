// Page glue: loads the word bank, wires the Start button, the in-drive status screen,
// screen wake lock, interruptions, settings, backup, and the post-drive log.
import { createSpeech, speechSupport } from './speech.js';
import { createSounds } from './sounds.js';
import { createStore, loadSettings, saveSettings, DEFAULT_SETTINGS } from './storage.js';
import { Scheduler, STAGES, STAGE_HE } from './scheduler.js';
import { Session, greetingWord, localDay, decideKind } from './session.js';
import { realClock, mockSpeech } from './mock.js';

const VERSION = '1.4.0'; // keep in sync with version.json (tests/version.test.mjs checks)
const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const MOCK = params.has('mock');

let settings = loadSettings();
const store = createStore();
let sched = new Scheduler(store.progress, { retention: settings.retention });
let items = [];
let session = null;
let wakeLock = null;
let lastStatus = {};
let tickTimer = null;
const clock = realClock();
// `sounds` is defined on the next line; the hook only runs later, during a session.
const speech = MOCK ? null : createSpeech(() => settings, {
  preroll: (ms) => sounds.preroll(ms),
  cue: () => sounds.play('turn', 0),
});
const sounds = createSounds(() => settings, (ms) => speech && speech.holdFor(ms));

// ------------------------------------------------------------------ helpers

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isOtherIOSBrowser = /CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(navigator.userAgent);
const isStandalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

// ------------------------------------------------------------------ data

async function loadWords() {
  const res = await fetch('data/words.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error('words.json ' + res.status);
  const data = await res.json();
  return data.items;
}

// ------------------------------------------------------------------ home screen

function todayNew() {
  const d = store.progress.daily;
  return d && d.day === localDay(Date.now()) ? d.newCount : 0;
}

function renderWarnings() {
  const w = [];
  const sup = speechSupport();
  if (isOtherIOSBrowser) w.push(['err', 'זיהוי הדיבור עובד באייפון רק ב-Safari. פתח את הקישור ב-Safari.']);
  if (isStandalone) w.push(['err', 'פתח את האתר מ-Safari ולא מקיצור במסך הבית: שם המיקרופון נכבה כשהאפליקציה ברקע.']);
  if (!sup.asr && !MOCK) w.push(['err', 'הדפדפן הזה לא תומך בזיהוי דיבור. צריך Safari באייפון (iOS 14.5 ומעלה).']);
  if (!sup.tts && !MOCK) w.push(['err', 'הדפדפן הזה לא תומך בהקראה.']);
  if (!('wakeLock' in navigator)) w.push(['warn', 'הדפדפן לא תומך בהשארת המסך דלוק. בהגדרות האייפון: תצוגה ובהירות > נעילה אוטומטית > אף פעם.']);
  if (speech) {
    const v = speech.listVoices();
    if ((v.en.length || v.he.length) && !v.he.length) w.push(['warn', 'לא נמצא קול עברי. בהגדרות האייפון: נגישות > תוכן מדובר > קולות > עברית.']);
  }
  if (!isIOS && !MOCK) w.push(['info', 'האתר בנוי ל-Safari באייפון. במחשב אפשר לנסות ב-Chrome.']);
  if (MOCK) w.push(['info', 'מצב בדיקה (mock): בלי מיקרופון, לומד מדומה עונה במקומך.']);
  if (store.lastError) w.push(['err', 'שמירת ההתקדמות בדפדפן נכשלה: ' + store.lastError.message]);
  $('#warnings').innerHTML = w.map(([k, t]) => `<p class="note ${k}">${esc(t)}</p>`).join('');
}

function renderHome() {
  const now = Date.now();
  const ids = items.map((i) => i.id);
  const counts = sched.stageCounts(ids);
  const due = sched.reviewDue(now).length + sched.shortTermDue(now).length;
  const unintro = ids.filter((id) => !sched.isIntroduced(id)).length;
  const newAvail = Math.max(0, Math.min(settings.newPerDay - todayNew(), unintro));
  const kind = decideKind(now, settings, sched, ids);
  const today = localDay(now);
  const morningWords = ids.filter((id) => { const r = sched.rec(id); return r.introducedAt && localDay(r.introducedAt) === today && !r.knownPassed; }).length;
  const parts = kind === 'evening'
    ? ['סשן ערב', `${morningWords} מילים מהבוקר`, `${due} חזרות ממתינות`]
    : ['סשן בוקר', `${due} חזרות ממתינות`, `${newAvail} מילים חדשות`];
  $('#plan').textContent = [...parts, `${settings.sessionMin} דקות`].join(' · ');

  $('#stages').innerHTML = `<h2>התקדמות</h2><div class="stages">${STAGES.map((s) => `
    <div class="stage s-${s}"><b>${counts[s]}</b><span>${STAGE_HE[s]}</span></div>`).join('')}</div>
    <div class="bar">${STAGES.map((s) => `<i class="s-${s}" style="flex:${counts[s] || 0}"></i>`).join('')}</div>
    <p class="muted">${items.length} מילים במאגר · "נשלטת" באב-הטיפוס = מרווח של 21 יום ומעלה (בדיקת משפט תגיע בשלב 2).</p>`;

  const last = (store.progress.sessions || []).at(-1);
  if (last) {
    const d = new Date(last.startedAt);
    const asr = last.answered ? Math.round(100 * (1 - (last.overrides || 0) / last.answered)) : null;
    $('#last').innerHTML = `<h2>הסשן האחרון</h2>
      <p class="muted">${d.toLocaleDateString('he-IL')} ${d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })} · ${last.kind === 'morning' ? 'בוקר' : 'ערב'} · ${last.activeMin} דקות</p>
      <div class="nums">
        <div><b>${last.newWords}</b><span>מילים חדשות</span></div>
        <div><b>${last.successPct ?? '–'}${last.successPct != null ? '%' : ''}</b><span>הצלחה</span></div>
        <div><b>${last.stubborn}</b><span>עקשניות</span></div>
      </div>
      <p class="muted">${last.answered} תשובות · ${last.overrides || 0} תיקוני "צדקתי"${asr != null ? ` (זיהוי נכון משוער: ${asr}%)` : ''} · ${last.silences} שתיקות · ${last.skips} דילוגים${last.mediaKeys ? ` · ${last.mediaKeys} לחיצות כפתורי מדיה` : ''}</p>`;
    $('#last').hidden = false;
  } else {
    $('#last').hidden = true;
  }
  renderLog(last);
  renderFlagged();
}

const RES_HE = {
  correct: 'נכון', 'hint-correct': 'נכון עם רמז', wrong: 'שגוי', dontknow: 'לא יודע', override: 'צדקתי (תוקן)',
  silence: 'שתיקה', skip: 'דילוג', repeated: 'חזר על המילה', 'not-heard': 'לא נשמע', 'known-claim': 'אני יודע',
  partial: 'נשמע חלקית – נשאל שוב', presented: 'הוצג',
};
const EX_HE = { present: 'הצגה', recognize: 'זיהוי', retrieve: 'שליפה' };

function renderLog(last) {
  const box = $('#log');
  if (!last) { box.innerHTML = '<p class="muted">עוד אין סשנים.</p>'; return; }
  const rows = (store.progress.log || []).filter((e) => e.sid === last.id);
  // For answers marked wrong, show what was expected under what was heard (to spot recognition errors).
  const expected = (e) => {
    if (!['wrong', 'dontknow', 'override', 'partial'].includes(e.res)) return '';
    const it = items.find((x) => x.id === e.id);
    if (!it) return '';
    const want = e.ex === 'recognize' ? it.he : it.word;
    return `<small class="muted" dir="auto">צפוי: ${esc(want)}</small>`;
  };
  box.innerHTML = `<table><thead><tr><th>מילה</th><th>תרגיל</th><th>נשמע</th><th>תוצאה</th><th>זמן</th></tr></thead><tbody>${rows.map((e) => `
    <tr class="r-${e.res}"><td dir="ltr">${esc(e.w)}</td><td>${EX_HE[e.ex] || ''}</td><td dir="auto">${esc(e.heard || '')}${expected(e) ? '<br>' + expected(e) : ''}</td>
    <td>${RES_HE[e.res] || esc(e.res)}</td><td>${e.rt != null ? (e.rt / 1000).toFixed(1) : ''}</td></tr>`).join('')}</tbody></table>`;
}

function renderFlagged() {
  const flagged = items.filter((it) => sched.rec(it.id).flagged);
  const stubborn = items.filter((it) => sched.rec(it.id).fails >= 5);
  const li = (it) => `<li><b dir="ltr">${esc(it.word)}</b> – ${esc(it.he)} <button class="link" data-unflag="${it.id}">הסר</button></li>`;
  $('#flagged').innerHTML = `
    <h3>מילים שסומנו בנסיעה</h3>${flagged.length ? `<ul>${flagged.map(li).join('')}</ul>` : '<p class="muted">אין. בנסיעה אומרים "flag" או "סמן".</p>'}
    <h3>מילים עקשניות</h3>${stubborn.length ? `<ul>${stubborn.map((it) => `<li><b dir="ltr">${esc(it.word)}</b> – ${esc(it.he)}</li>`).join('')}</ul>` : '<p class="muted">אין.</p>'}`;
}

// ------------------------------------------------------------------ word list

function renderWords() {
  const q = ($('#wq').value || '').trim().toLowerCase();
  const list = items.filter((it) => !q || it.word.toLowerCase().includes(q) || it.he.includes(q));
  $('#words').innerHTML = list.slice(0, 400).map((it) => {
    const st = sched.stage(it.id);
    return `<details class="word"><summary><b dir="ltr">${esc(it.word)}</b> <span>${esc(it.he)}</span> <em class="s-${st}">${STAGE_HE[st]}</em></summary>
      <dl>
        <dt>חלק דיבר</dt><dd dir="ltr">${esc(it.pos)}</dd>
        <dt>הגדרה</dt><dd dir="ltr">${esc(it.def)}</dd>
        <dt>צירופים</dt><dd dir="ltr">${esc((it.collocations || []).join('; '))}</dd>
        <dt>דוגמה</dt><dd dir="ltr">${esc(it.example)}</dd>
        <dt>משפחת מילים</dt><dd dir="ltr">${esc(it.family || '–')}</dd>
        <dt>מילה מבלבלת</dt><dd>${it.confusable ? `<span dir="ltr">${esc(it.word)} ≠ ${esc(it.confusable.w)}</span> (${esc(it.confusable.he)})` : '–'}</dd>
        <dt>תשובות מקובלות</dt><dd>${esc([it.he, ...(it.he_alt || [])].join(' · '))}</dd>
        <dt>הגייה</dt><dd><button class="link" data-say="${it.id}">השמע</button></dd>
      </dl></details>`;
  }).join('');
}

// ------------------------------------------------------------------ drive screen

const PHASE_HE = {
  speaking: ['האפליקציה מדברת', 'speaking'], opening: ['האפליקציה מדברת', 'speaking'],
  listening: ['תורך לדבר', 'listening'], thinking: ['בודק…', 'thinking'],
  paused: ['מושהה – אמור "המשך"', 'paused'], offline: ['אין חיבור לזיהוי דיבור – ממתין', 'offline'],
  interrupted: ['הופסק – ימשיך כשתחזור', 'paused'], ended: ['הסשן הסתיים', 'ended'],
};

function renderDrive() {
  const s = lastStatus;
  const [label, cls] = PHASE_HE[s.phase] || ['', ''];
  const lang = s.phase === 'listening' ? (s.lang === 'he' ? ' · בעברית' : ' · באנגלית') : '';
  $('#d-phase').textContent = label + lang;
  $('#d-phase').className = 'phase ' + cls;
  // The whole screen turns green while the mic is open, so it is clear at a glance whose turn it is.
  document.body.classList.toggle('ph-listening', s.phase === 'listening');
  $('#d-seg').textContent = s.seg || '';
  $('#d-time').textContent = session ? fmtTime(session.remainingMs()) : '';
  const pct = s.answered ? Math.round((100 * s.correct) / s.answered) + '%' : '–';
  $('#d-counts').textContent = `${s.answered || 0} תשובות · הצלחה ${pct} · ${s.newWords || 0} מילים חדשות`;
  $('#d-pause').textContent = s.paused ? 'המשך' : 'עצור';
  $('#d-wake').textContent = wakeLock ? 'המסך יישאר דלוק' : ('wakeLock' in navigator ? '' : 'שים לב: המסך עלול להיכבות');
}

function showDrive() {
  $('#home').hidden = true;
  $('#drive').hidden = false;
  document.body.classList.add('driving');
  lastStatus = { phase: 'speaking' };
  renderDrive();
  clearInterval(tickTimer);
  tickTimer = setInterval(renderDrive, 1000);
}

function showHome() {
  clearInterval(tickTimer);
  $('#drive').hidden = true;
  $('#home').hidden = false;
  document.body.classList.remove('driving', 'ph-listening');
  renderWarnings();
  renderHome();
  renderWords();
}

const ui = {
  status(s) { lastStatus = s; renderDrive(); },
  log() { saveDiag(); }, // keep the speech timeline even if the tab is closed mid-drive
  ended() {},
  settingsChanged(s) { saveSettings(s); },
  waitVisible() {
    return new Promise((res) => {
      if (document.visibilityState === 'visible') return res();
      const h = () => {
        if (document.visibilityState === 'visible') { document.removeEventListener('visibilitychange', h); res(); }
      };
      document.addEventListener('visibilitychange', h);
    });
  },
};

// ------------------------------------------------------------------ wake lock & interruptions

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; renderDrive(); });
  } catch {
    wakeLock = null;
  }
  renderDrive();
}

function releaseWakeLock() {
  try { wakeLock && wakeLock.release(); } catch { /* ignore */ }
  wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (!session) return;
  if (document.visibilityState === 'hidden') session.command('interrupt');
  else requestWakeLock();
});

// ------------------------------------------------------------------ steering-wheel / media keys (experimental)

let mediaAudio = null;
let mediaKeyCount = 0;

function silentWavURL(seconds = 2) {
  const rate = 8000;
  const n = rate * seconds;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

function startMediaKeys() {
  mediaKeyCount = 0;
  if (!('mediaSession' in navigator)) return;
  try {
    mediaAudio = new Audio(silentWavURL());
    mediaAudio.loop = true;
    mediaAudio.play().catch(() => {});
    navigator.mediaSession.metadata = new MediaMetadata({ title: 'אנגלית בנסיעה', artist: 'אוצר מילים' });
    const on = (action, cmd) => {
      try {
        navigator.mediaSession.setActionHandler(action, () => {
          mediaKeyCount++;
          if (!session) return;
          session.command(cmd === 'toggle' ? (session.paused ? 'resume' : 'pause') : cmd);
        });
      } catch { /* unsupported action */ }
    };
    on('play', 'toggle');
    on('pause', 'toggle');
    on('nexttrack', 'skip');
    on('previoustrack', 'repeat');
  } catch { /* ignore */ }
}

function stopMediaKeys() {
  if (mediaAudio) { mediaAudio.pause(); mediaAudio = null; }
  if ('mediaSession' in navigator) {
    for (const a of ['play', 'pause', 'nexttrack', 'previoustrack']) {
      try { navigator.mediaSession.setActionHandler(a, null); } catch { /* ignore */ }
    }
  }
}

// ------------------------------------------------------------------ start

async function ensureMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return true;
  try {
    const st = await navigator.mediaDevices.getUserMedia({ audio: true });
    st.getTracks().forEach((t) => t.stop());
    return true;
  } catch (e) {
    return !(e && (e.name === 'NotAllowedError' || e.name === 'SecurityError'));
  }
}

async function onStart() {
  if (session || !items.length) return;
  // Everything audio-related must be unlocked synchronously inside this tap (iOS rule).
  sounds.unlock();
  const greeted = speech ? speech.unlock(greetingWord(Date.now()) + '.') : Promise.resolve();
  requestWakeLock();
  if (settings.mediaKeys) startMediaKeys();
  showDrive();
  if (!MOCK) {
    // Let the greeting finish before the mic check; opening the mic mid-sentence cuts the audio.
    await greeted;
    const ok = await ensureMic();
    speech.markMicClosed();
    if (!ok) {
      showHome();
      $('#warnings').insertAdjacentHTML('afterbegin', '<p class="note err">אין הרשאה למיקרופון. ב-Safari: לחיצה על aA בשורת הכתובת > הגדרות אתר > מיקרופון > אפשר. ואז שוב התחל.</p>');
      releaseWakeLock();
      return;
    }
  }
  sched = new Scheduler(store.progress, { retention: settings.retention });
  const sp = MOCK
    ? mockSpeech({ clock, items, realtime: true, profile: { pauseSilent: params.has('pausewait') }, onEvent: (e) => { if (e.type === 'say') console.log('[say]', e.lang, e.t); else console.log('[hear]', e.text); } })
    : speech;
  session = new Session({ items, sched, store, speech: sp, clock, ui, settings, sounds, greeted: !MOCK, appVersion: VERSION });
  window.__session = session;
  let summary = null;
  try {
    summary = await session.start();
  } finally {
    if (summary && settings.mediaKeys) {
      summary.mediaKeys = mediaKeyCount;
      const ss = store.progress.sessions;
      if (ss && ss.length) { ss[ss.length - 1].mediaKeys = mediaKeyCount; store.save(); }
    }
    session = null;
    saveDiag();
    releaseWakeLock();
    stopMediaKeys();
    showHome();
  }
}

// ------------------------------------------------------------------ diagnostics

const DKEY = 'english-drive.diag.v1';

function saveDiag() {
  if (!speech) return;
  try { localStorage.setItem(DKEY, JSON.stringify(speech.diag().slice(-1500))); } catch { /* ignore */ }
}

function diagnosticsText() {
  let events = speech ? speech.diag() : [];
  if (!events.length) { try { events = JSON.parse(localStorage.getItem(DKEY) || '[]'); } catch { events = []; } }
  const last = (store.progress.sessions || []).at(-1);
  const log = last ? (store.progress.log || []).filter((e) => e.sid === last.id) : [];
  const v = speech ? speech.listVoices() : { chosen: {} };
  const t0 = events.length ? events[0][0] : 0;
  return JSON.stringify({
    app: 'english-drive', version: VERSION, ua: navigator.userAgent, at: new Date().toISOString(),
    settings: { ...settings, voiceQ: undefined, voiceA: undefined, voiceHe: undefined },
    voices: { q: v.chosen.q && v.chosen.q.name, a: v.chosen.a && v.chosen.a.name, he: v.chosen.he && v.chosen.he.name },
    lastSession: last || null,
    log: log.map((e) => ({ t: e.t, w: e.w, ex: e.ex, res: e.res, heard: e.heard, rt: e.rt, raw: e.raw })),
    events: events.map(([t, type, d]) => [t - t0, type, d]),
  });
}

async function copyDiagnostics() {
  const text = diagnosticsText();
  try {
    await navigator.clipboard.writeText(text);
    $('#diag-status').textContent = 'הועתק. הדבק את זה בשיחה עם Claude.';
  } catch {
    const ta = $('#diag-text');
    ta.hidden = false;
    ta.value = text;
    ta.select();
    $('#diag-status').textContent = 'סמן את הטקסט, העתק והדבק בשיחה עם Claude.';
  }
}

// ------------------------------------------------------------------ settings

const FIELDS = ['sessionMin', 'newPerDay', 'answerWindowMs', 'sessionKind', 'rate', 'retention', 'sounds', 'turnCue', 'speakDelayMs', 'voiceQ', 'voiceA', 'voiceHe', 'mediaKeys'];

function fillVoiceSelects() {
  if (!speech) return;
  const v = speech.listVoices();
  const opts = (list, chosen) => `<option value="">אוטומטי${chosen ? ` (${esc(chosen.name)})` : ''}</option>` +
    list.map((x) => `<option value="${esc(x.voiceURI)}">${esc(x.name)}${/enhanced|premium/i.test(x.name + x.voiceURI) ? ' ★' : ''}</option>`).join('');
  $('#voiceQ').innerHTML = opts(v.en, v.chosen.q);
  $('#voiceA').innerHTML = opts(v.en, v.chosen.a);
  $('#voiceHe').innerHTML = opts(v.he, v.chosen.he);
  for (const k of ['voiceQ', 'voiceA', 'voiceHe']) $('#' + k).value = settings[k] || '';
}

function fillSettings() {
  for (const k of FIELDS) {
    const el = $('#' + k);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!settings[k];
    else el.value = String(settings[k]);
  }
  fillVoiceSelects();
}

function readSettings() {
  const s = { ...settings };
  for (const k of FIELDS) {
    const el = $('#' + k);
    if (!el) continue;
    if (el.type === 'checkbox') s[k] = el.checked;
    else if (typeof DEFAULT_SETTINGS[k] === 'number') s[k] = Number(el.value);
    else s[k] = el.value;
  }
  return s;
}

// ------------------------------------------------------------------ wiring

function wire() {
  $('#start').addEventListener('click', onStart);
  $('#d-pause').addEventListener('click', () => session && session.command(session.paused ? 'resume' : 'pause'));
  $('#d-skip').addEventListener('click', () => session && session.command('skip'));
  $('#d-finish').addEventListener('click', () => session && session.command('finish'));
  $('#settings').addEventListener('change', () => {
    settings = readSettings();
    saveSettings(settings);
    renderHome();
  });
  $('#test-voices').addEventListener('click', () => {
    if (!speech) return;
    speech.unlock('');
    speech.say([
      { t: 'איך אומרים: ערבות ביצוע?', lang: 'he' },
      { t: 'What does accrual mean?', lang: 'en', v: 'q' },
      { t: 'Performance bond.', lang: 'en', v: 'a' },
    ]);
  });
  $('#export').addEventListener('click', () => {
    const blob = new Blob([store.exportText()], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `english-drive-backup-${localDay(Date.now())}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
  $('#import').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    try {
      store.importText(await f.text());
      location.reload();
    } catch (err) {
      alert('הייבוא נכשל: ' + err.message);
    }
  });
  $('#reset').addEventListener('click', () => {
    if (confirm('למחוק את כל ההתקדמות? אי אפשר לבטל.')) { store.reset(); location.reload(); }
  });
  $('#wq').addEventListener('input', renderWords);
  $('#diag-copy').addEventListener('click', copyDiagnostics);
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (t.dataset && t.dataset.say && speech) {
      const it = items.find((x) => x.id === t.dataset.say);
      speech.unlock('');
      speech.say([{ t: it.word, lang: 'en', v: 'q' }, { t: it.example, lang: 'en', v: 'a' }]);
    }
    if (t.dataset && t.dataset.unflag) {
      sched.setFlag(t.dataset.unflag, false);
      store.save();
      renderFlagged();
    }
  });
  if (speech) {
    const again = () => { fillVoiceSelects(); renderWarnings(); };
    window.speechSynthesis.addEventListener?.('voiceschanged', again);
    setTimeout(again, 800);
  }
}

// ------------------------------------------------------------------ updates
// Safari keeps an open tab on the old code for days. When a newer version is published, reload
// (only on the home screen, never during a drive, and at most once per version to avoid loops).
async function checkForUpdate() {
  if (session || MOCK) return;
  try {
    const res = await fetch('version.json', { cache: 'no-store' });
    if (!res.ok) return;
    const { version } = await res.json();
    if (!version || version === VERSION) return;
    const key = 'english-drive.reloaded-for';
    if (sessionStorage.getItem(key) === version) return;
    sessionStorage.setItem(key, version);
    location.reload();
  } catch { /* offline: keep the current version */ }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !session) checkForUpdate();
});

async function main() {
  $('#version').textContent = VERSION;
  wire();
  fillSettings();
  renderWarnings();
  try {
    items = await loadWords();
  } catch (e) {
    $('#plan').textContent = 'טעינת מאגר המילים נכשלה. בדוק חיבור ורענן.';
    return;
  }
  $('#start').disabled = false;
  showHome();
  if ('serviceWorker' in navigator && !MOCK) navigator.serviceWorker.register('sw.js').catch(() => {});
  checkForUpdate();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}

main();
