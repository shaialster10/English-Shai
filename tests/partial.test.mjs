// A correct answer whose start was cut off ("שנצברה" instead of "הוצאה שנצברה") is asked again,
// not marked wrong; a second fragment counts as wrong. Run: node tests/partial.test.mjs
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Scheduler } from '../js/scheduler.js';
import { Session } from '../js/session.js';
import { virtualClock } from '../js/mock.js';

const items = JSON.parse(readFileSync(new URL('../data/words.json', import.meta.url), 'utf8')).items;
const byId = new Map(items.map((i) => [i.id, i]));

async function run(quizAnswers) {
  const clock = virtualClock(+new Date('2026-12-07T07:30:00'));
  const store = { progress: {}, save() {} };
  const sched = new Scheduler(store.progress, { fuzz: false });
  const said = [];
  let q = 0;
  const speak = (text) => { clock.advance(800); const onsetAt = clock.now(); clock.advance(900); return { kind: 'speech', alts: [text], onsetAt, openAt: onsetAt - 800 }; };
  const speech = {
    async say(segs) { segs.forEach((x) => said.push(x.t)); clock.advance(1500); return { aborted: false }; },
    abort() {},
    async listen(opts) {
      clock.advance(300);
      opts.onOpen?.();
      const ctx = opts.ctx || {};
      const it = byId.get(ctx.id);
      if (ctx.phase === 'present2') return speak(it.word);
      if (ctx.phase === 'quiz' && ctx.id === 'accrual' && q < quizAnswers.length) return speak(quizAnswers[q++]);
      if (ctx.phase === 'quiz') return speak(ctx.ex === 'recognize' ? it.he : it.word);
      if (ctx.phase === 'feedback') return speak(ctx.ex === 'recognize' ? it.he : it.word);
      clock.advance(opts.startTimeoutMs);
      return { kind: 'silence' };
    },
  };
  const settings = { sessionMin: 15, newPerDay: 1, answerWindowMs: 7000, sessionKind: 'morning', rate: 1 };
  const s = new Session({ items, sched, store, speech, clock, ui: {}, settings, sounds: { play: () => 0 } });
  await s.start();
  const log = store.progress.log.filter((e) => e.id === 'accrual' && e.ex !== 'present');
  return { log, said };
}

{
  const { log, said } = await run(['שנצברה', 'הוצאה שנצברה']);
  assert.deepEqual(log.slice(0, 2).map((e) => e.res), ['partial', 'correct']);
  assert.ok(said.some((t) => t.includes('לא שמעתי את כל התשובה')), 'asked again');
}
{
  const { log } = await run(['שנצברה', 'שנצברה']);
  assert.deepEqual(log.slice(0, 2).map((e) => e.res), ['partial', 'wrong'], 'only one retry');
}
{
  const { log } = await run(['סטייה']);
  assert.equal(log[0].res, 'wrong', 'a different word is still wrong');
}
console.log('partial answer tests OK');
