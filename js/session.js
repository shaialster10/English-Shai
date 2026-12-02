// Session manager: plain code (no language model) that decides what comes next,
// runs the voice exercises, handles voice commands, and saves after every item.
// DOM-free so it can be simulated in Node with a mock speech engine and a virtual clock.
import { matchEnglish, matchHebrew, detectCommand, normEn, lev, isPartialAnswer } from './text.js';
import { STUBBORN_FAILS } from './scheduler.js';

const MIN = 60_000;
const he = (t) => ({ t, lang: 'he' });
const en = (t, v = 'q') => ({ t, lang: 'en', v });

class Restart extends Error { constructor(resumed = false) { super('restart'); this.resumed = resumed; } }
class Skip extends Error { constructor() { super('skip'); } }
class Finish extends Error { constructor() { super('finish'); } }
class Fatal extends Error { constructor(code) { super(code); this.code = code; } }

const pad = (n) => String(n).padStart(2, '0');
export function localDay(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function greetingWord(t) {
  const h = new Date(t).getHours();
  if (h < 12) return 'בוקר טוב';
  if (h < 17) return 'צהריים טובים';
  return 'ערב טוב';
}

/**
 * Morning = new words; evening = first review of the morning's words.
 * With no new words yet today (e.g. the morning drive was skipped) the morning layout is used.
 */
export function decideKind(now, settings, sched, order) {
  const k = settings.sessionKind;
  if (k === 'morning' || k === 'evening') return k;
  const today = localDay(now);
  const introducedToday = order.some((id) => {
    const r = sched.rec(id);
    return r.introducedAt && localDay(r.introducedAt) === today;
  });
  return new Date(now).getHours() >= 13 && introducedToday ? 'evening' : 'morning';
}

/** Session layout from the spec ("מבנה סשן נסיעה"), scaled to the session length. */
export function buildSegments(kind, lengthMin) {
  const k = lengthMin / 45;
  // Minutes 25-45 belong to linking words and sentence building (stage 2).
  // In the prototype that time is an extra review round ("סבב חזרות נוסף").
  const raw = kind === 'morning'
    ? [['due', 0, 14], ['new', 14, 25], ['extra', 25, 45]]
    : [['morning', 0, 8], ['due', 8, 25], ['extra', 25, 45]];
  return raw.map(([key, a, b]) => ({ key, from: a * k * MIN, to: b * k * MIN }));
}

const SEG_LINE = {
  due: 'חזרות שהגיע זמנן.',
  new: 'עוברים למילים חדשות.',
  morning: 'חוזרים על מילות הבוקר.',
  extra: 'סבב חזרות נוסף.',
};
export const SEG_NAME = {
  due: 'חזרות שהגיע זמנן',
  new: 'מילים חדשות',
  morning: 'חזרה על מילות הבוקר',
  extra: 'סבב חזרות נוסף',
};

const QUIZ_CMDS = ['repeat', 'skip', 'hint', 'pause', 'dontknow', 'wait', 'slower', 'normal', 'timeleft', 'finish', 'flag'];

export class Session {
  /**
   * @param {object} o
   * @param {object[]} o.items word bank
   * @param {import('./scheduler.js').Scheduler} o.sched
   * @param {{progress:object, save:Function}} o.store
   * @param {object} o.speech { say(segs), listen(opts), abort() }
   * @param {{now:Function, sleep:Function}} o.clock
   * @param {object} o.ui { status(s), log(e), waitVisible() }
   * @param {object} o.settings
   * @param {{play:Function}} o.sounds
   */
  constructor(o) {
    Object.assign(this, o);
    this.byId = new Map(this.items.map((it) => [it.id, it]));
    this.order = this.items.map((it) => it.id);
    this.ext = null;
    this.paused = false;
    this.errStreak = 0;
    this.prevId = null;
  }

  get p() { return this.store.progress; }
  now() { return this.clock.now(); }

  // ------------------------------------------------------------ lifecycle

  /** Begin (or resume) a session. Returns a promise that resolves when it ends. */
  start() {
    const now = this.now();
    const c = this.p.current;
    this.resumed = !!(c && !c.ended && now - c.lastActivity < 90 * MIN);
    this.cur = this.resumed ? c : this._newSession(now);
    this.p.current = this.cur;
    this.segs = buildSegments(this.cur.kind, this.cur.lengthMin);
    this.lastTick = now;
    this._persist();
    return this._run();
  }

  _newSession(now) {
    const kind = decideKind(now, this.settings, this.sched, this.order);
    const lengthMin = this.settings.sessionMin;
    const capacity = Math.round(25 * (lengthMin / 45) * 6);
    return {
      id: 's' + now,
      kind,
      lengthMin,
      startedAt: now,
      lastActivity: now,
      activeMs: 0,
      seg: 0,
      announced: 0,
      brake: this.sched.reviewDue(now).length > capacity,
      later: {},
      skipped: [],
      morningDone: [],
      extraDone: [],
      stats: { answered: 0, correct: 0, newWords: 0, known: 0, silences: 0, overrides: 0, skips: 0 },
      ended: false,
    };
  }

  /** External control (screen buttons, steering-wheel keys, page hidden). */
  command(cmd) {
    if (!this.cur || this.cur.ended) return;
    if (cmd === 'resume' && !this.paused) return;
    this.ext = cmd;
    this.speech.abort();
  }

  async _run() {
    this._status({ phase: 'speaking' });
    try {
      if (this.resumed) await this._sayInfo([he('ממשיכים מהמקום שעצרנו.')]);
      else await this._sayInfo(this._greeting());
      while (!this.cur.ended) {
        this._tick();
        if (this.cur.activeMs >= this.cur.lengthMin * MIN) break;
        this._advanceByTime();
        if (this.cur.seg >= this.segs.length) break;
        const pick = this._pickNext();
        if (!pick) {
          this.cur.seg++;
          if (this.cur.seg >= this.segs.length) { this.cur.exhausted = true; break; }
          continue;
        }
        if (pick.fromSegment && this.cur.announced < this.cur.seg) {
          this.cur.announced = this.cur.seg;
          this.sounds.play('segment');
          await this._sayInfo([he(SEG_LINE[this.segs[this.cur.seg].key])]);
        }
        await this._runItem(pick.id);
      }
    } catch (e) {
      if (e instanceof Fatal) {
        this.fatal = e.code;
        try { await this.speech.say([he('אין הרשאה למיקרופון. צריך לאשר את המיקרופון בהגדרות של ספארי, ואז ללחוץ שוב על התחל.')]); } catch { /* ignore */ }
      } else if (!(e instanceof Finish)) {
        this.error = e;
        console.error(e);
      }
    }
    return this._finish();
  }

  async _finish() {
    const now = this.now();
    this._tick();
    const c = this.cur;
    c.ended = true;
    c.endedAt = now;
    const s = c.stats;
    const stubborn = this.order.filter((id) => this.sched.rec(id).fails >= STUBBORN_FAILS).length;
    const pct = s.answered ? Math.round((100 * s.correct) / s.answered) : null;
    const nextAt = c.kind === 'morning' ? now + 10 * 60 * MIN : nextMorning(now);
    // The evening drive also reviews today's new words, even though FSRS has them due later.
    const todaysWords = c.kind === 'morning'
      ? this.order.filter((id) => { const r = this.sched.rec(id); return r.introducedAt && localDay(r.introducedAt) === localDay(now) && !r.knownPassed && this.sched.dueAt(id) > nextAt; }).length
      : 0;
    const nextDue = this.sched.countDueBy(nextAt) + todaysWords;
    const summary = {
      id: c.id, kind: c.kind, startedAt: c.startedAt, endedAt: now, activeMin: Math.round(c.activeMs / MIN),
      newWords: s.newWords, known: s.known, answered: s.answered, correct: s.correct, successPct: pct,
      stubborn, silences: s.silences, overrides: s.overrides, skips: s.skips, nextDue,
    };
    this.p.sessions = [...(this.p.sessions || []), summary].slice(-100);
    this.p.current = null;
    this._persist();
    this._status({ phase: 'ended' });
    if (!this.fatal) {
      const segs = [];
      segs.push(he(c.exhausted ? 'סיימנו את כל מה שמתוכנן להיום.' : 'סיימנו.'));
      segs.push(he(`מילים חדשות: ${s.newWords}.`));
      if (pct !== null) segs.push(he(`שיעור הצלחה: ${pct} אחוז.`));
      segs.push(he(`מילים עקשניות: ${stubborn}.`));
      let next = `בנסיעה הבאה מחכות בערך ${nextDue} חזרות`;
      if (c.kind === 'evening' && this._unintroduced().length) next += `, ועוד ${this.settings.newPerDay} מילים חדשות`;
      segs.push(he(next + '.'));
      try { await this.speech.say(segs); } catch { /* ignore */ }
    }
    this.ui.ended?.(summary);
    return summary;
  }

  _greeting() {
    const now = this.now();
    // When the app already said "בוקר טוב" inside the Start tap (iOS audio unlock), don't repeat it.
    const g = this.greeted ? '' : greetingWord(now) + '. ';
    if (this.cur.kind === 'evening') {
      const m = this._morningWords().length;
      const r = this.sched.reviewDue(now).length;
      if (m && r) return [he(`${g}קודם חוזרים על ${m} המילים מהבוקר, ואחר כך ${r} חזרות. מתחילים.`)];
      if (m) return [he(`${g}חוזרים על ${m} המילים מהבוקר. מתחילים.`)];
      return [he(`${g}היום: ${r} חזרות. מתחילים.`)];
    }
    const r = this.sched.reviewDue(now).length;
    const n = this._newAvailable();
    const segs = [];
    if (r && n) segs.push(he(`${g}היום: ${r} חזרות, ועוד ${n} מילים חדשות. מתחילים.`));
    else if (n) segs.push(he(`${g}היום: ${n} מילים חדשות. מתחילים.`));
    else if (r) segs.push(he(`${g}היום: ${r} חזרות. מתחילים.`));
    else segs.push(he(`${g}אין כרגע חזרות או מילים חדשות. מתחילים בסבב חזרות.`));
    if (this.cur.brake) segs.push(he('יש הרבה חזרות שהצטברו, אז היום בלי מילים חדשות.'));
    return segs;
  }

  // ------------------------------------------------------------ time & segments

  _tick() {
    const now = this.now();
    if (!this.paused) this.cur.activeMs += Math.max(0, now - this.lastTick);
    this.lastTick = now;
  }

  _advanceByTime() {
    while (this.cur.seg < this.segs.length && this.cur.activeMs >= this.segs[this.cur.seg].to) this.cur.seg++;
  }

  remainingMs() {
    if (!this.cur) return 0;
    const active = this.cur.activeMs + (this.paused ? 0 : Math.max(0, this.now() - this.lastTick));
    return Math.max(0, this.cur.lengthMin * MIN - active);
  }

  // ------------------------------------------------------------ choosing items

  _todayNew() {
    const d = this.p.daily;
    return d && d.day === localDay(this.now()) ? d.newCount : 0;
  }

  _unintroduced() {
    return this.order.filter((id) => !this.sched.isIntroduced(id));
  }

  _newAvailable() {
    if (this.cur.brake) return 0;
    return Math.max(0, Math.min(this.settings.newPerDay - this._todayNew(), this._unintroduced().length));
  }

  _morningWords() {
    const today = localDay(this.now());
    return this.order
      .filter((id) => {
        const r = this.sched.rec(id);
        return r.introducedAt && localDay(r.introducedAt) === today && r.introducedAt < this.cur.startedAt
          && !r.knownPassed;
      })
      .sort((a, b) => this.sched.rec(a).introducedAt - this.sched.rec(b).introducedAt);
  }

  _blocked(id, now) {
    return (this.cur.later[id] || 0) > now;
  }

  _similar(a, b) {
    if (!a || !b) return false;
    const A = this.byId.get(a), B = this.byId.get(b);
    const wa = normEn(A.word), wb = normEn(B.word);
    if (A.confusable && normEn(A.confusable.w) === wb) return true;
    if (B.confusable && normEn(B.confusable.w) === wa) return true;
    const fa = wa.split(' ')[0], fb = wb.split(' ')[0];
    if (fa.length >= 5 && fb.length >= 5 && fa.slice(0, 5) === fb.slice(0, 5)) return true;
    return lev(wa, wb) <= 2;
  }

  /** Prefer an item that is not the previous one and not similar to it; `allowPrev` as a last resort. */
  _choose(list, allowPrev = false) {
    const prev = this.prevId;
    const cand = list.filter((id) => id !== prev);
    return cand.find((id) => !this._similar(id, prev)) || cand[0] || (allowPrev && list.includes(prev) ? prev : null);
  }

  _segmentPool(seg, now) {
    const ok = (id) => !this._blocked(id, now) && !this.cur.skipped.includes(id);
    switch (seg.key) {
      case 'due':
        return this.sched.reviewDue(now).filter(ok);
      case 'new': {
        if (this._newAvailable() <= 0) return [];
        return this._unintroduced().filter(ok).slice(0, 4);
      }
      case 'morning':
        return this._morningWords().filter((id) => ok(id) && !this.cur.morningDone.includes(id));
      case 'extra': {
        const due = this.sched.reviewDue(now).filter(ok);
        const recent = this.sched.introducedIds()
          .filter((id) => ok(id) && !this.cur.extraDone.includes(id) && !due.includes(id)
            && (this.sched.rec(id).lastReview || 0) < now - 10 * MIN
            && this.sched.dueAt(id) <= now + 7 * 24 * 60 * MIN)
          .map((id) => [id, this.sched.retrievability(id, now)])
          .sort((x, y) => x[1] - y[1])
          .map((x) => x[0]);
        return [...due, ...recent];
      }
      default:
        return [];
    }
  }

  _pickNext() {
    const now = this.now();
    const seg = this.segs[this.cur.seg];
    // 1. First-day / relearning steps that are due now (time-sensitive).
    const st = this.sched.shortTermDue(now).filter((id) => !this._blocked(id, now));
    let id = this._choose(st);
    if (id) return { id, fromSegment: false };
    // 2. This segment's own queue.
    id = this._choose(this._segmentPool(seg, now));
    if (id) return { id, fromSegment: true };
    // 3. Learning steps due within a few minutes: pull them forward rather than wait in silence.
    const soon = this.sched.shortTermDue(now + 3 * MIN).filter((x) => !this._blocked(x, now));
    id = this._choose(soon);
    if (id) return { id, fromSegment: false };
    // 4. Last segment: any pending learning item that fits in the remaining time.
    if (this.cur.seg === this.segs.length - 1) {
      id = this._choose(this.sched.shortTermDue(now + this.remainingMs()));
      if (id) return { id, fromSegment: false };
      // Only the word we just asked is left: ask it again rather than end the drive early.
      id = this._choose(soon, true);
      if (id) return { id, fromSegment: false };
    }
    return null;
  }

  // ------------------------------------------------------------ speech wrappers

  _status(extra = {}) {
    const c = this.cur;
    const seg = c && this.segs ? this.segs[Math.min(c.seg, this.segs.length - 1)] : null;
    this.ui.status?.({
      kind: c?.kind,
      seg: seg ? SEG_NAME[seg.key] : '',
      remainingMs: this.remainingMs(),
      answered: c?.stats.answered || 0,
      correct: c?.stats.correct || 0,
      newWords: c?.stats.newWords || 0,
      paused: this.paused,
      ...extra,
    });
  }

  async _say(segs) {
    this._status({ phase: 'speaking' });
    const r = await this.speech.say(segs);
    if (r && r.aborted && this.ext) await this._onExternal();
  }

  /** An informational line (greeting, segment change): an interruption just moves on. */
  async _sayInfo(segs) {
    try {
      await this._say(segs);
    } catch (e) {
      if (!(e instanceof Restart) && !(e instanceof Skip)) throw e;
    }
  }

  /** Listen once. Converts external commands / errors into control-flow exceptions. */
  async _listen(lang, opts = {}) {
    for (;;) {
      this._status({ phase: 'opening', lang });
      // "Your turn": a short tone right before the mic opens (playing audio while iOS is starting
      // the recording can disturb it), then the screen turns green once the mic is really open.
      if (opts.cue) {
        const ms = this.sounds.play('turn', 0);
        if (ms) await this.clock.sleep(Math.min(ms, 250));
      }
      const onOpen = () => this._status({ phase: 'listening', lang });
      const r = await this.speech.listen({
        lang,
        startTimeoutMs: opts.startTimeoutMs ?? this.settings.answerWindowMs,
        maxMs: opts.maxMs ?? 15_000,
        endSilenceMs: opts.endSilenceMs ?? (lang === 'he' ? 1300 : 1100),
        expect: opts.expect,
        onOpen,
        ctx: opts.ctx,
      });
      this._status({ phase: 'thinking' });
      if (r.kind === 'aborted') {
        if (this.ext) await this._onExternal();
        throw new Restart(true);
      }
      if (r.kind === 'error') {
        if (r.error === 'not-allowed' || r.error === 'service-not-allowed') throw new Fatal('mic');
        this.errStreak++;
        if (r.error === 'network' || this.errStreak >= 3) {
          await this._waitForRecognizer(lang);
          throw new Restart(true);
        }
        await this.clock.sleep(1200);
        continue;
      }
      this.errStreak = 0;
      return r;
    }
  }

  async _onExternal() {
    const e = this.ext;
    this.ext = null;
    if (e === 'interrupt') {
      this._tick();
      this.paused = true;
      this._status({ phase: 'interrupted' });
      await this.ui.waitVisible?.();
      await this.clock.sleep(1500);
      this.ext = null; // a button pressed while away is stale now
      this.paused = false;
      this.lastTick = this.now();
      throw new Restart(true);
    }
    if (e === 'pause') { await this._pauseMode(); throw new Restart(true); }
    if (e === 'skip') throw new Skip();
    if (e === 'finish') throw new Finish();
    if (e === 'repeat') throw new Restart(false);
    throw new Restart(false);
  }

  async _waitForRecognizer(lang) {
    this._tick();
    this.paused = true;
    this._status({ phase: 'offline' });
    await this.speech.say([he('אין חיבור לזיהוי הדיבור. אמשיך כשהקליטה תחזור.')]);
    for (;;) {
      await this.clock.sleep(8000);
      if (this.ext === 'finish') { this.ext = null; this.paused = false; this.lastTick = this.now(); throw new Finish(); }
      this.ext = null;
      const r = await this.speech.listen({ lang, startTimeoutMs: 2500, maxMs: 4000, endSilenceMs: 800, ctx: { phase: 'probe' } });
      if (r.kind === 'error' && (r.error === 'not-allowed' || r.error === 'service-not-allowed')) throw new Fatal('mic');
      if (r.kind !== 'error') break;
    }
    this.errStreak = 0;
    this.paused = false;
    this.lastTick = this.now();
  }

  async _pauseMode() {
    this._tick();
    this.paused = true;
    this._persist();
    this._status({ phase: 'paused' });
    await this.speech.say([he('עצרתי. כדי להמשיך, תגיד: המשך.')]);
    const pauseStart = this.now();
    let lang = 'he';
    for (;;) {
      if (this.ext === 'resume') { this.ext = null; break; }
      if (this.ext === 'finish') { this.ext = null; this._unpause(); throw new Finish(); }
      this.ext = null;
      if (this.now() - pauseStart > 30 * MIN) { this._unpause(); throw new Finish(); }
      this._status({ phase: 'paused' });
      const r = await this.speech.listen({ lang, startTimeoutMs: 8000, maxMs: 10_000, endSilenceMs: 900, ctx: { phase: 'pause' } });
      lang = lang === 'he' ? 'en' : 'he';
      if (r.kind === 'error') { await this.clock.sleep(2000); continue; }
      if (r.kind === 'speech') {
        const c = detectCommand(r.alts, ['resume', 'finish']);
        if (c === 'resume') break;
        if (c === 'finish') { this._unpause(); throw new Finish(); }
      }
    }
    this._unpause();
    this._status({ phase: 'speaking' });
  }

  _unpause() {
    this.paused = false;
    this.lastTick = this.now();
  }

  // ------------------------------------------------------------ items

  async _runItem(id) {
    const ex = this.sched.exerciseFor(id);
    this.cur.currentId = id;
    this._status({ phase: 'speaking', ex });
    try {
      if (ex === 'present') await this._present(id);
      else await this._quiz(id, ex);
    } finally {
      this.prevId = id;
      const segKey = this.segs[Math.min(this.cur.seg, this.segs.length - 1)].key;
      if (segKey === 'morning' && !this.cur.morningDone.includes(id)) this.cur.morningDone.push(id);
      if (segKey === 'extra' && !this.cur.extraDone.includes(id)) this.cur.extraDone.push(id);
      this.cur.currentId = null;
      this.cur.lastActivity = this.now();
      this._tick();
      this._persist();
    }
  }

  _log(e) {
    const entry = { t: this.now(), sid: this.cur.id, ...e };
    this.p.log = [...(this.p.log || []), entry].slice(-4000);
    this.ui.log?.(entry);
  }

  _skip(id, ex) {
    this.cur.stats.skips++;
    this.cur.later[id] = this.now() + 5 * MIN;
    if (!this.cur.skipped.includes(id)) this.cur.skipped.push(id);
    this.sched.postpone(id, this.now(), 5 * MIN);
    this._log({ id, w: this.byId.get(id).word, ex, res: 'skip' });
  }

  async _present(id) {
    const it = this.byId.get(id);
    // Phase 1: the word alone, so "I know it" can cut the presentation short.
    let phase = 1;
    let said = false;
    let heard = '';
    for (let tries = 0; tries < 6; tries++) {
      try {
        if (phase === 1) {
          await this._say([en(`New word: ${it.word}.`)]);
          const r = await this._listen('en', { startTimeoutMs: 3000, maxMs: 6000, endSilenceMs: 900, ctx: { phase: 'present1', id } });
          if (r.kind === 'speech') {
            const c = detectCommand(r.alts, ['known', 'repeat', 'skip', 'pause', 'finish', 'slower', 'normal']);
            if (c === 'known') {
              this.sched.introduce(id, this.now(), { knownClaim: true });
              this.cur.stats.known++;
              this._log({ id, w: it.word, ex: 'present', res: 'known-claim', heard: r.alts[0] });
              await this._say([he('בסדר. אבדוק אותך בעוד כמה דקות.')]);
              return;
            }
            if (c === 'repeat') continue;
            if (c === 'skip') { this._skip(id, 'present'); return; }
            if (c === 'finish') throw new Finish();
            if (c === 'pause') { await this._pauseMode(); continue; }
            if (c === 'slower' || c === 'normal') { this._setRate(c); continue; }
          }
          phase = 2;
        }
        if (phase === 2) {
          const segs = [en(it.def + '.', 'a'), he(`בעברית: ${it.he}.`), en(`For example: ${it.example}`, 'a')];
          if (it.collocations?.length) segs.push(en(`Common phrases: ${it.collocations.slice(0, 2).join('; ')}.`, 'a'));
          segs.push(en(`Say it: ${it.word}.`));
          await this._say(segs);
          phase = 3;
        }
        // Phase 3: the learner repeats the word (one retry).
        const expect = (alts) => matchEnglish(alts, it, this.items).ok;
        for (let k = 0; k < 2 && !said; k++) {
          if (k === 1) await this._say([en(it.word + '.')]);
          const r = await this._listen('en', { startTimeoutMs: 6000, maxMs: 10_000, endSilenceMs: 900, expect, cue: true, ctx: { phase: 'present2', id } });
          if (r.kind !== 'speech') continue;
          heard = r.alts[0];
          if (matchEnglish(r.alts, it, this.items).ok) { said = true; this.sounds.play('good'); break; }
          const c = detectCommand(r.alts, ['skip', 'pause', 'finish', 'repeat']);
          if (c === 'finish') throw new Finish();
          if (c === 'skip') break;
          if (c === 'pause') { await this._pauseMode(); continue; }
        }
        break;
      } catch (e) {
        if (e instanceof Restart) { phase = Math.min(phase, 2); continue; }
        if (e instanceof Skip) {
          if (phase >= 3) break; // already presented: count it
          this._skip(id, 'present'); return;
        }
        throw e;
      }
    }
    this.sched.introduce(id, this.now());
    const day = localDay(this.now());
    if (!this.p.daily || this.p.daily.day !== day) this.p.daily = { day, newCount: 0 };
    this.p.daily.newCount++;
    this.cur.stats.newWords++;
    this._log({ id, w: it.word, ex: 'present', res: said ? 'repeated' : 'not-heard', heard });
  }

  _setRate(c) {
    this.settings.rate = c === 'slower' ? 0.8 : 1;
    this.ui.settingsChanged?.(this.settings);
  }

  _question(it, ex) {
    return ex === 'recognize'
      ? [en(`What does ${it.word} mean?`)]
      : [he(`איך אומרים: ${it.he_q || it.he}?`)];
  }

  _answerSegs(it, ex) {
    return ex === 'recognize'
      ? [en(it.word, 'a'), he(`פירושו: ${it.he}.`)]
      : [en(it.word + '.', 'a')];
  }

  _hintSegs(it, ex) {
    if (ex === 'recognize') return [he('רמז:'), en(it.example, 'a')];
    const words = it.word.split(/\s+/).length;
    const segs = [he('רמז:'), en(it.def + '.', 'a'), he('מתחיל באות'), en(it.word[0].toUpperCase() + '.', 'a')];
    if (words > 1) segs.push(he(words === 2 ? 'שתי מילים.' : `${words} מילים.`));
    return segs;
  }

  async _quiz(id, ex) {
    const it = this.byId.get(id);
    const lang = ex === 'recognize' ? 'he' : 'en';
    const base = ex === 'recognize' ? matchHebrew : matchEnglish;
    const matcher = (alts) => base(alts, it, this.items);
    const expect = (alts) => matcher(alts).ok;
    let needAsk = true;
    let prefix = [];
    let qEnd = this.now();
    let silences = 0;
    let hinted = false;
    let partialRetried = false;
    let windowMs = this.settings.answerWindowMs;
    for (let guard = 0; guard < 25; guard++) {
      try {
        if (needAsk) {
          const p = prefix;
          needAsk = false;
          prefix = [];
          await this._say([...p, ...this._question(it, ex)]);
          qEnd = this.now();
        }
        const r = await this._listen(lang, { startTimeoutMs: windowMs, expect, cue: true, ctx: { phase: 'quiz', id, ex } });
        windowMs = this.settings.answerWindowMs;
        if (r.kind === 'silence') {
          silences++;
          if (silences === 1) { needAsk = true; prefix = [he('שוב:')]; continue; }
          // Second silence: not a failure (the driver may be busy). Give the answer, come back later.
          this.cur.stats.silences++;
          this.cur.later[id] = this.now() + 3 * MIN;
          this.sched.postpone(id, this.now(), 3 * MIN);
          this._log({ id, w: it.word, ex, res: 'silence' });
          await this._say([...this._answerSegs(it, ex), he('נחזור לזה.')]);
          return;
        }
        const rt = Math.max(0, r.onsetAt - Math.max(qEnd, r.openAt || 0));
        const m = matcher(r.alts);
        if (m.ok) return await this._onCorrect(it, ex, { m, rt, hinted, r });
        const c = detectCommand(r.alts, QUIZ_CMDS);
        switch (c) {
          case 'repeat': needAsk = true; continue;
          case 'slower': case 'normal':
            this._setRate(c);
            await this._say([he(c === 'slower' ? 'בסדר, לאט יותר.' : 'קצב רגיל.')]);
            needAsk = true; continue;
          case 'wait': windowMs = 15_000; continue;
          case 'timeleft':
            await this._say([he(`נשארו ${Math.ceil(this.remainingMs() / MIN)} דקות.`)]);
            needAsk = true; continue;
          case 'flag':
            this.sched.setFlag(id, true);
            await this._say([he('סימנתי.')]);
            continue;
          case 'hint':
            hinted = true;
            await this._say(this._hintSegs(it, ex));
            continue;
          case 'skip': this._skip(id, ex); return;
          case 'pause': await this._pauseMode(); needAsk = true; prefix = [he('ממשיכים:')]; continue;
          case 'finish': throw new Finish();
          case 'dontknow': return await this._onWrong(it, ex, { rt, hinted, r, dontknow: true });
          default:
            // Only part of a correct answer was heard (often the start was cut off): ask again once, no penalty.
            if (!partialRetried && isPartialAnswer(r.alts, it, lang)) {
              partialRetried = true;
              this._log({ id, w: it.word, ex, res: 'partial', heard: r.alts[0], alts: r.alts.slice(0, 3), raw: r.raw });
              needAsk = true;
              prefix = [he('לא שמעתי את כל התשובה. שוב:')];
              continue;
            }
            return await this._onWrong(it, ex, { rt, hinted, r });
        }
      } catch (e) {
        if (e instanceof Restart) { needAsk = true; prefix = e.resumed ? [he('ממשיכים:')] : []; continue; }
        if (e instanceof Skip) { this._skip(id, ex); return; }
        throw e;
      }
    }
  }

  async _onCorrect(it, ex, { m, rt, hinted, r }) {
    const g = this.sched.grade(it.id, { exercise: ex, correct: true, rtMs: rt, hinted, now: this.now() });
    this.cur.stats.answered++;
    this.cur.stats.correct++;
    this._log({ id: it.id, w: it.word, ex, res: hinted ? 'hint-correct' : 'correct', heard: m.heard, alts: r.alts.slice(0, 3), rt: Math.round(rt), rating: g.rating, stage: g.after, raw: r.raw });
    this.sounds.play('good');
    const segs = [];
    if (g.known) segs.push(he('מצוין. המילה תחזור רק בעוד חודש בערך.'));
    else if (ex === 'retrieve' && (m.quality === 'fuzzy' || hinted)) segs.push(en(it.word + '.', 'a'));
    if (segs.length) {
      try { await this._say(segs); } catch (e) { if (e instanceof Finish) throw e; /* restart/skip: nothing left to do */ }
    }
  }

  async _onWrong(it, ex, { rt, hinted, r, dontknow = false }) {
    if (!dontknow) this.sounds.play('bad');
    const lang = ex === 'recognize' ? 'he' : 'en';
    const stubborn = this.sched.rec(it.id).fails + 1 >= STUBBORN_FAILS;
    const segs = [...this._answerSegs(it, ex)];
    if (stubborn) {
      segs.push(he('זו מילה עקשנית, אז עוד דוגמה:'), en(it.example, 'a'));
      if (it.confusable) segs.push(he('לא לבלבל עם'), en(it.confusable.w, 'a'), he(it.confusable.he + '.'));
    }
    segs.push(he('תגיד את זה.'));
    let override = false;
    let repeated = false;
    let finish = false;
    try {
      await this._say(segs);
      const allowed = dontknow ? ['pause', 'finish'] : ['override', 'pause', 'finish'];
      const base = ex === 'recognize' ? matchHebrew : matchEnglish;
      const matcher = (a) => base(a, it, this.items);
      const fr = await this._listen(lang, { startTimeoutMs: 5000, maxMs: 9000, endSilenceMs: 900, expect: (a) => matcher(a).ok, cue: true, ctx: { phase: 'feedback', id: it.id, ex } });
      if (fr.kind === 'speech') {
        const c = detectCommand(fr.alts, allowed);
        if (c === 'override') override = true;
        else if (c === 'finish') finish = true;
        else if (c === 'pause') await this._pauseMode();
        else if (matcher(fr.alts).ok) repeated = true;
      }
    } catch (e) {
      if (e instanceof Finish) finish = true;
      else if (!(e instanceof Restart) && !(e instanceof Skip)) throw e;
    }
    const g = this.sched.grade(it.id, { exercise: ex, correct: override, rtMs: rt, hinted, now: this.now() });
    this.cur.stats.answered++;
    if (override) { this.cur.stats.correct++; this.cur.stats.overrides++; }
    this._log({
      id: it.id, w: it.word, ex, res: override ? 'override' : dontknow ? 'dontknow' : 'wrong',
      heard: r.alts[0], alts: r.alts.slice(0, 3), rt: Math.round(rt), rating: g.rating, stage: g.after, repeated, raw: r.raw,
    });
    if (override && !finish) {
      try { await this._say([he('סליחה, רשמתי כנכון.')]); } catch (e) { if (e instanceof Finish) finish = true; }
    } else if (repeated) this.sounds.play('good');
    if (finish) throw new Finish();
  }

  _persist() {
    this.store.save();
  }
}

function nextMorning(now) {
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(10, 0, 0, 0);
  return +d;
}
