// Test doubles: a virtual clock and a simulated learner that "speaks" answers.
// Used by tests/sim.mjs (Node) and by the page with ?mock=1 (browser smoke test).

export function virtualClock(start = Date.now()) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    advance(ms) { t += ms; },
    set(ms) { t = ms; },
  };
}

export function realClock() {
  return { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
}

export function seededRng(seed = 1) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = s;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Simulated learner. Knowledge of each word grows with exposures.
 * opts: { clock, items, rng, profile: { silence, command, knownClaim, override }, realtime }
 */
export function mockSpeech({ clock, items, rng = Math.random, profile = {}, realtime = false, onEvent }) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const seen = {};
  const P = { silence: 0.04, command: 0.06, knownClaim: 0.08, override: 0.05, ...profile };
  let aborter = null;
  let gen = 0; // like the real engine: abort() cancels only the calls in flight
  const wait = async (ms) => {
    if (realtime) {
      await new Promise((res) => { const t = setTimeout(res, Math.min(ms, 40)); aborter = () => { clearTimeout(t); res(); }; });
    }
    clock.advance?.(ms);
  };
  const api = {
    said: [],
    heardLog: [],
    async say(segs) {
      const g = gen;
      for (const s of segs) {
        api.said.push(s);
        onEvent?.({ type: 'say', ...s });
        await wait(500 + s.t.length * 55);
        if (g !== gen) return { aborted: true };
      }
      return { aborted: false };
    },
    abort() { gen++; aborter?.(); },
    async listen(opts) {
      const g = gen;
      const ctx = opts.ctx || {};
      const it = byId.get(ctx.id);
      await wait(250);
      if (g !== gen) return { kind: 'aborted' };
      const openAt = clock.now();
      opts.onOpen?.();
      const speak = async (text, delay) => {
        await wait(delay);
        const onsetAt = clock.now();
        await wait(700 + text.length * 45);
        api.heardLog.push({ ctx, text });
        onEvent?.({ type: 'hear', text, ctx });
        return { kind: 'speech', alts: [text], onsetAt, openAt, raw: { sim: true } };
      };
      const silence = async () => { await wait(opts.startTimeoutMs); return g !== gen ? { kind: 'aborted' } : { kind: 'silence' }; };
      switch (ctx.phase) {
        case 'present1':
          return rng() < P.knownClaim ? speak('I know it', 600) : silence();
        case 'present2':
          return speak(it.word, 900);
        case 'pause':
          if (P.pauseSilent) return silence();
          return speak(rng() < 0.5 ? 'continue' : 'המשך', 1500);
        case 'probe':
          return silence();
        case 'feedback':
          if (rng() < P.override) return speak(ctx.ex === 'recognize' ? 'צדקתי' : 'I was right', 600);
          return speak(ctx.ex === 'recognize' ? it.he : it.word, 800);
        case 'quiz': {
          const n = (seen[it.id] = (seen[it.id] || 0) + 1);
          const x = rng();
          if (x < P.silence) return silence();
          if (x < P.silence + P.command) {
            const cmds = ['repeat', 'hint', 'skip', "I don't know", 'pause', 'wait', 'flag'];
            return speak(cmds[Math.floor(rng() * cmds.length)], 900);
          }
          const pCorrect = Math.min(0.95, 0.55 + 0.08 * n);
          const delay = 800 + rng() * 6000;
          if (rng() < pCorrect) {
            const ans = ctx.ex === 'recognize'
              ? (rng() < 0.3 && it.he_alt?.length ? it.he_alt[0] : it.he)
              : (rng() < 0.2 ? `um, ${it.word}` : it.word);
            return speak(ans, delay);
          }
          return speak(ctx.ex === 'recognize' ? 'משהו אחר לגמרי' : 'something else', delay);
        }
        default:
          return silence();
      }
    },
  };
  return api;
}
