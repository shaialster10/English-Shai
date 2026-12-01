// Short feedback tones (correct / wrong / new segment) with Web Audio. No audio files needed.

export function createSounds(getSettings, onPlay) {
  let ctx = null;

  function unlock() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      if (!ctx) ctx = new AC();
      if (ctx.state !== 'running') ctx.resume();
      const b = ctx.createBuffer(1, 1, 22050);
      const s = ctx.createBufferSource();
      s.buffer = b;
      s.connect(ctx.destination);
      s.start(0);
    } catch { /* ignore */ }
  }

  function tone(freq, start, dur, gain = 0.2, type = 'sine') {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, start);
    g.gain.linearRampToValueAtTime(gain, start + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    o.connect(g).connect(ctx.destination);
    o.start(start);
    o.stop(start + dur + 0.03);
  }

  const SHAPES = {
    good: [[660, 0, 0.1], [990, 0.09, 0.16]],
    bad: [[300, 0, 0.14, 0.22, 'triangle'], [220, 0.13, 0.24, 0.22, 'triangle']],
    segment: [[523, 0, 0.13], [659, 0.12, 0.13], [784, 0.24, 0.22]],
  };

  function play(name) {
    if (!getSettings().sounds || !ctx || !SHAPES[name]) return 0;
    try {
      if (ctx.state !== 'running') ctx.resume();
      const t = ctx.currentTime + 0.12; // small delay: the audio route may still be switching after the mic closes
      let end = 0;
      for (const [f, at, dur, gain, type] of SHAPES[name]) {
        tone(f, t + at, dur, gain, type);
        end = Math.max(end, at + dur);
      }
      const ms = Math.round((end + 0.12) * 1000) + 80;
      onPlay?.(ms);
      return ms;
    } catch {
      return 0;
    }
  }

  return { unlock, play };
}
