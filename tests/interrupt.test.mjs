// Interrupting the session (page hidden, pause, skip, repeat) at every kind of spoken line must not end it.
// Run: node tests/interrupt.test.mjs
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Scheduler } from '../js/scheduler.js';
import { Session } from '../js/session.js';
import { virtualClock, mockSpeech, seededRng } from '../js/mock.js';
const items = JSON.parse(readFileSync(new URL('../data/words.json', import.meta.url), 'utf8')).items;
for (const trigger of ['מתחילים', 'עוברים', 'New word', 'איך אומרים', 'What does']) {
  for (const cmd of ['interrupt', 'pause', 'skip', 'repeat']) {
    const clock = virtualClock(+new Date('2026-12-07T07:30:00'));
    const store = { progress: {}, save() {} };
    const sched = new Scheduler(store.progress, {});
    let fired = 0, s;
    const speech = mockSpeech({ clock, items, rng: seededRng(5), profile: { pauseSilent: false }, onEvent: (e) => {
      if (e.type === 'say' && e.t.includes(trigger) && fired < 2) { fired++; s.command(cmd); if (cmd === 'pause') setTimeout(() => s.command('resume'), 0); }
    } });
    s = new Session({ items, sched, store, speech, clock, ui: { waitVisible: async () => {} }, settings: { sessionMin: 45, newPerDay: 15, answerWindowMs: 7000, sessionKind: 'auto', rate: 1 }, sounds: { play() {} } });
    const sum = await s.start();
    assert.ok(!s.error, `${trigger}/${cmd}: ${s.error}`);
    assert.ok(sum.newWords >= 10, `${trigger}/${cmd}: session ended early (${sum.newWords} new words)`);
  }
}
console.log('interrupt matrix OK');
