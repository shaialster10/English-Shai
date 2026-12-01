// Spaced-repetition state per item: FSRS card (ts-fsrs) + the spec's five word stages.
import { fsrs, generatorParameters, createEmptyCard, Rating, State } from '../vendor/ts-fsrs.mjs';

export { Rating, State };

export const STAGES = ['new', 'learning', 'familiar', 'available', 'mastered'];
export const STAGE_HE = {
  new: 'חדשה', learning: 'בלמידה', familiar: 'מוכרת', available: 'זמינה', mastered: 'נשלטת',
};

const MIN = 60_000;
const DAY = 86_400_000;
export const STUBBORN_FAILS = 5;
export const FIRST_RECALL_DELAY = 2 * MIN; // first recall ~2 minutes after the presentation
export const KNOWN_DELAY_DAYS = 30; // "I know it" + passed quick check -> back in about a month

/** Automatic grade from correctness and response time (spec: "ציון אוטומטי"). */
export function autoRating({ correct, rtMs, hinted, exercise }) {
  if (!correct) return Rating.Again;
  let r;
  if (hinted || rtMs > 6000) r = Rating.Hard;
  else if (rtMs < 2000) r = Rating.Easy;
  else r = Rating.Good;
  // Recognition (EN->HE) is the easy direction; it never earns "Easy".
  if (exercise === 'recognize' && r === Rating.Easy) r = Rating.Good;
  return r;
}

function serCard(c) {
  return {
    ...c,
    due: new Date(c.due).toISOString(),
    last_review: c.last_review ? new Date(c.last_review).toISOString() : null,
  };
}

function deCard(c) {
  const out = { ...c, due: new Date(c.due) };
  if (c.last_review) out.last_review = new Date(c.last_review); else delete out.last_review;
  return out;
}

export class Scheduler {
  /**
   * @param {object} progress persisted object; uses progress.items = { [id]: record }
   * @param {object} opts { retention }
   */
  constructor(progress, opts = {}) {
    this.p = progress;
    this.p.items ||= {};
    this.f = fsrs(generatorParameters({
      request_retention: opts.retention ?? 0.9,
      enable_fuzz: opts.fuzz ?? true,
      enable_short_term: true,
      learning_steps: ['2m', '10m'],
      relearning_steps: ['10m'],
      maximum_interval: 3650,
    }));
  }

  rec(id) {
    return this.p.items[id] || {
      stage: 'new', card: null, introducedAt: null, fails: 0, reviews: 0, correct: 0,
      knownClaim: false, flagged: false, lastReview: null,
    };
  }

  _save(id, r) { this.p.items[id] = r; }

  stage(id) { return this.rec(id).stage; }

  card(id) {
    const r = this.rec(id);
    return r.card ? deCard(r.card) : null;
  }

  isIntroduced(id) { return this.rec(id).stage !== 'new'; }

  /** Which exercise this item needs now, by stage. */
  exerciseFor(id) {
    const r = this.rec(id);
    if (r.stage === 'new') return 'present';
    if (r.knownClaim) return 'retrieve'; // quick check after "I know it"
    if (r.stage === 'learning') return 'recognize';
    return 'retrieve';
  }

  /** Presentation done: item enters "learning", first recall in ~2 minutes. */
  introduce(id, now, { knownClaim = false } = {}) {
    const r = { ...this.rec(id) };
    const c = createEmptyCard(new Date(now));
    c.due = new Date(now + FIRST_RECALL_DELAY);
    r.card = serCard(c);
    r.stage = 'learning';
    r.introducedAt = now;
    r.knownClaim = knownClaim;
    this._save(id, r);
  }

  /**
   * Apply one graded answer.
   * @returns {{rating:number, before:string, after:string, known?:boolean, intervalDays:number}}
   */
  grade(id, { exercise, correct, rtMs, hinted, now }) {
    const r = { ...this.rec(id) };
    const before = r.stage;
    let card = r.card ? deCard(r.card) : createEmptyCard(new Date(now));
    let rating = autoRating({ correct, rtMs, hinted, exercise });

    if (r.knownClaim) {
      r.knownClaim = false;
      if (correct && !hinted && rtMs <= 6000) {
        // Passed the quick check: schedule about a month out.
        card = this.f.next(card, new Date(now), Rating.Easy).card;
        card.due = new Date(now + KNOWN_DELAY_DAYS * DAY);
        card.scheduled_days = KNOWN_DELAY_DAYS;
        card.stability = Math.max(card.stability, KNOWN_DELAY_DAYS);
        r.card = serCard(card);
        r.stage = 'available';
        r.knownPassed = true;
        r.reviews++; r.correct++; r.lastReview = now;
        this._save(id, r);
        return { rating: Rating.Easy, before, after: r.stage, known: true, intervalDays: KNOWN_DELAY_DAYS };
      }
    }

    card = this.f.next(card, new Date(now), rating).card;
    r.card = serCard(card);
    r.reviews++;
    r.lastReview = now;
    if (!correct) {
      r.fails++;
      if (before !== 'learning') r.stage = 'learning';
    } else {
      r.correct++;
      if (before === 'learning' && !hinted) r.stage = 'familiar';
      else if (before === 'familiar' && exercise === 'retrieve' && !hinted && rtMs < 4000) r.stage = 'available';
      // Spec: "נשלטת" also needs correct use in a sentence (stage 2). Prototype: interval only.
      else if (before === 'available' && card.scheduled_days >= 21) r.stage = 'mastered';
    }
    this._save(id, r);
    return { rating, before, after: r.stage, intervalDays: card.scheduled_days };
  }

  /** Re-show soon without grading (silence / skip). */
  postpone(id, now, ms) {
    const r = { ...this.rec(id) };
    if (!r.card) return;
    const c = deCard(r.card);
    if (c.state !== State.Review) {
      c.due = new Date(Math.max(+c.due, now + ms));
      r.card = serCard(c);
      this._save(id, r);
    }
  }

  setFlag(id, on = true) {
    const r = { ...this.rec(id), flagged: on };
    this._save(id, r);
  }

  isStubborn(id) { return this.rec(id).fails >= STUBBORN_FAILS; }

  retrievability(id, now) {
    const c = this.card(id);
    if (!c || c.state === State.New) return 0;
    return this.f.get_retrievability(c, new Date(now), false);
  }

  /** Introduced items still in short-term steps (first day / relearning). */
  isShortTerm(id) {
    const c = this.card(id);
    return !!c && c.state !== State.Review;
  }

  dueAt(id) {
    const c = this.card(id);
    return c ? +c.due : Infinity;
  }

  introducedIds() {
    return Object.keys(this.p.items).filter((id) => this.p.items[id].stage !== 'new');
  }

  /** Short-term (learning/relearning) items due by `until`, earliest first. */
  shortTermDue(until) {
    return this.introducedIds()
      .filter((id) => this.isShortTerm(id) && this.dueAt(id) <= until)
      .sort((a, b) => this.dueAt(a) - this.dueAt(b));
  }

  /** Long-term reviews that are due, the ones closest to being forgotten first. */
  reviewDue(now) {
    const ids = this.introducedIds().filter((id) => !this.isShortTerm(id) && this.dueAt(id) <= now);
    const R = Object.fromEntries(ids.map((id) => [id, this.retrievability(id, now)]));
    return ids.sort((a, b) => R[a] - R[b]);
  }

  countDueBy(t) {
    return this.introducedIds().filter((id) => this.dueAt(id) <= t).length;
  }

  stageCounts(allIds) {
    const out = Object.fromEntries(STAGES.map((s) => [s, 0]));
    for (const id of allIds) out[this.stage(id)]++;
    return out;
  }
}
