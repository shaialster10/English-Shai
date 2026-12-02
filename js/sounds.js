// Short tones with Web Audio (no audio files): correct, wrong, new segment, and "your turn" (mic open).
// Also a silent pre-roll that wakes the audio route before the app speaks.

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
    turn: [[1568, 0, 0.08, 0.22]], // one short high blip: the mic is open, your turn
  };

  function play(name, delay = 0.12) {
    const s = getSettings();
    if (!ctx || !SHAPES[name]) return 0;
    if (name === 'turn' ? s.turnCue === false : !s.sounds) return 0;
    try {
      if (ctx.state !== 'running') ctx.resume();
      const t = ctx.currentTime + delay; // default delay: the audio route may still be switching after the mic closes
      let end = 0;
      for (const [f, at, dur, gain, type] of SHAPES[name]) {
        tone(f, t + at, dur, gain, type);
        end = Math.max(end, at + dur);
      }
      const ms = Math.round((end + delay) * 1000) + 80;
      onPlay?.(ms);
      return ms;
    } catch {
      return 0;
    }
  }

  /** Play silence for `ms` (wakes Bluetooth / the playback route), resolve when done. */
  function preroll(ms) {
    return new Promise((resolve) => {
      if (!ctx) return resolve();
      try {
        if (ctx.state !== 'running') ctx.resume();
        const b = ctx.createBuffer(1, Math.max(1, Math.round((ctx.sampleRate * ms) / 1000)), ctx.sampleRate);
        const src = ctx.createBufferSource();
        src.buffer = b;
        src.connect(ctx.destination);
        src.start();
      } catch { /* ignore */ }
      setTimeout(resolve, ms);
    });
  }

  return { unlock, play, preroll };
}
