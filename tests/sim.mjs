// Simulates two weeks of morning/evening drives with a virtual clock and a mock learner.
// Run: node tests/sim.mjs
import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Scheduler } from '../js/scheduler.js';
import { Session, localDay } from '../js/session.js';
import { virtualClock, mockSpeech, seededRng } from '../js/mock.js';

const MIN = 60_000;
const dataPath = new URL('../data/words.json', import.meta.url);
const items = existsSync(dataPath)
  ? JSON.parse(readFileSync(dataPath, 'utf8')).items
  : Array.from({ length: 300 }, (_, i) => ({
    id: 'w' + i, word: 'term' + String.fromCharCode(97 + (i % 26)) + i, pos: 'noun', he: 'מונח ' + i, he_alt: [],
    def: 'a definition', collocations: ['a term'], example: 'An example sentence.', family: '', confusable: null,
  }));

function run({ days = 14, seed = 7, sessionMin = 45, verbose = false } = {}) {
  const rng = seededRng(seed);
  const start = new Date('2026-12-06T07:30:00');
  const clock = virtualClock(+start);
  const store = { progress: {}, saves: 0, save() { this.saves++; } };
  const settings = { sessionMin, newPerDay: 15, answerWindowMs: 7000, sessionKind: 'auto', rate: 1, retention: 0.9 };
  const sched = new Scheduler(store.progress, { retention: 0.9 });
  const speech = mockSpeech({ clock, items, rng });
  const sounds = { play() {} };
  const ui = { waitVisible: async () => {} };
  const summaries = [];
  return (async () => {
    for (let d = 0; d < days; d++) {
      for (const hour of [7.5, 17.5]) {
        const day = new Date(start);
        day.setDate(day.getDate() + d);
        day.setHours(Math.floor(hour), (hour % 1) * 60, 0, 0);
        if (clock.now() < +day) clock.set(+day);
        const s = new Session({ items, sched, store, speech, clock, ui, settings, sounds });
        const before = store.saves;
        const sum = await s.start();
        assert.ok(store.saves > before, 'saved progress during session');
        assert.ok(!s.error, 'no session error: ' + s.error);
        summaries.push(sum);
        if (verbose) console.log(localDay(sum.startedAt), sum.kind, JSON.stringify(sum));
        // Each session respects its length (plus at most one item of overrun).
        assert.ok(sum.activeMin <= sessionMin + 2, `session too long: ${sum.activeMin}`);
      }
    }
    return { store, sched, summaries, speech };
  })();
}

const { store, sched, summaries, speech } = await run({ verbose: true });

// Daily new-word cap respected.
const perDay = {};
for (const e of store.progress.log.filter((e) => e.ex === 'present' && e.res !== 'skip' && e.res !== 'known-claim')) {
  perDay[localDay(e.t)] = (perDay[localDay(e.t)] || 0) + 1;
}
for (const [day, n] of Object.entries(perDay)) assert.ok(n <= 15, `too many new words on ${day}: ${n}`);

// Evening sessions after a morning with new words use the evening layout.
assert.ok(summaries.some((s) => s.kind === 'evening'), 'evening sessions happen');

// Stage distribution after two weeks.
const ids = items.map((i) => i.id);
const counts = sched.stageCounts(ids);
console.log('stages after 14 days:', counts);
assert.ok(counts.familiar + counts.available + counts.mastered > 50, 'words progress through stages');

// Spoken content sanity: no "undefined"/"null" in anything said.
const bad = speech.said.filter((s) => /undefined|null|NaN|\[object/.test(s.t));
assert.equal(bad.length, 0, 'bad TTS text: ' + JSON.stringify(bad.slice(0, 3)));

const log = store.progress.log;
const answered = log.filter((e) => ['correct', 'hint-correct', 'wrong', 'dontknow', 'override'].includes(e.res));
console.log('log entries:', log.length, 'answered:', answered.length,
  'success:', Math.round(100 * answered.filter((e) => e.res !== 'wrong' && e.res !== 'dontknow').length / answered.length) + '%');
const byEx = {};
for (const e of log) byEx[e.ex + ':' + e.res] = (byEx[e.ex + ':' + e.res] || 0) + 1;
console.log(byEx);

// Resume: interrupt a session mid-way (page reload), then start again within 90 minutes.
{
  const rng = seededRng(3);
  const clock = virtualClock(+new Date('2026-12-21T07:30:00'));
  const store2 = { progress: JSON.parse(JSON.stringify(store.progress)), save() {} };
  const sched2 = new Scheduler(store2.progress, {});
  const settings = { sessionMin: 45, newPerDay: 15, answerWindowMs: 7000, sessionKind: 'auto', rate: 1 };
  const speech2 = mockSpeech({ clock, items, rng });
  const s1 = new Session({ items, sched: sched2, store: store2, speech: speech2, clock, ui: {}, settings, sounds: { play() {} } });
  // Simulate a crash after ~5 minutes: stop the virtual world by making "finish" happen without clearing current.
  const p = s1.start();
  // Let it run until it ends normally (virtual), then fabricate an unfinished current to test resume.
  await p;
  store2.progress.current = { ...store2.progress.sessions.at(-1), id: 'sX', kind: 'morning', lengthMin: 45, startedAt: clock.now() - 10 * MIN,
    lastActivity: clock.now() - 5 * MIN, activeMs: 10 * MIN, seg: 0, announced: 0, brake: false, later: {}, skipped: [], morningDone: [], extraDone: [],
    stats: { answered: 3, correct: 2, newWords: 0, known: 0, silences: 0, overrides: 0, skips: 0 }, ended: false };
  const s2 = new Session({ items, sched: sched2, store: store2, speech: speech2, clock, ui: {}, settings, sounds: { play() {} } });
  const sum2 = await s2.start();
  assert.ok(s2.resumed, 'session resumed');
  assert.ok(speech2.said.some((x) => x.t.includes('ממשיכים מהמקום שעצרנו')), 'resume line spoken');
  assert.ok(sum2.activeMin <= 47, 'resumed session keeps the elapsed time: ' + sum2.activeMin);
}

console.log('sim OK');
