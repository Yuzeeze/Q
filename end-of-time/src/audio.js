// Generative ambience: a sinking drone, a pad that thins out, and a clock that ticks slower
// and slower until it stops. Nothing plays until the user turns sound on.
export function createAudio() {
  let ctx = null;
  let master = null;
  let nodes = null;
  let enabled = false;
  let tickClock = 0;

  function build() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = 0;
    master.connect(ctx.destination);
    const comp = ctx.createDynamicsCompressor();
    comp.connect(master);

    const droneFilter = ctx.createBiquadFilter();
    droneFilter.type = 'lowpass';
    droneFilter.frequency.value = 180;
    droneFilter.Q.value = 0.7;
    const droneGain = ctx.createGain();
    droneGain.gain.value = 0.2;
    droneFilter.connect(droneGain).connect(comp);
    [
      [55, 'sawtooth', 0.5],
      [55.35, 'sawtooth', 0.5],
      [27.5, 'sine', 0.9],
    ].forEach(([f, type, g]) => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = f;
      const gg = ctx.createGain();
      gg.gain.value = g;
      o.connect(gg).connect(droneFilter);
      o.start();
    });

    const padFilter = ctx.createBiquadFilter();
    padFilter.type = 'lowpass';
    padFilter.frequency.value = 1400;
    padFilter.Q.value = 0.5;
    const padGain = ctx.createGain();
    padGain.gain.value = 0.05;
    padFilter.connect(padGain).connect(comp);
    const padOsc = [220, 277.18, 329.63, 493.88, 659.25].map((f, i) => {
      const o = ctx.createOscillator();
      o.type = i % 2 ? 'triangle' : 'sine';
      o.frequency.value = f;
      const base = (Math.random() - 0.5) * 16;
      o.detune.value = base;
      const g = ctx.createGain();
      g.gain.value = 0.3 / (1 + i * 0.35);
      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.05 + Math.random() * 0.12;
      const lg = ctx.createGain();
      lg.gain.value = g.gain.value * 0.6;
      lfo.connect(lg).connect(g.gain);
      lfo.start();
      o.connect(g).connect(padFilter);
      o.start();
      return { o, base };
    });

    const noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuf;
    noise.loop = true;
    const airFilter = ctx.createBiquadFilter();
    airFilter.type = 'bandpass';
    airFilter.frequency.value = 3200;
    airFilter.Q.value = 3;
    const airGain = ctx.createGain();
    airGain.gain.value = 0.012;
    noise.connect(airFilter).connect(airGain).connect(comp);
    noise.start();

    nodes = { comp, droneFilter, droneGain, padFilter, padGain, padOsc, airGain, noiseBuf };
    return true;
  }

  function tick(forward) {
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = nodes.noiseBuf;
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = forward ? 2100 : 3300;
    f.Q.value = 9;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.16, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
    src.connect(f).connect(g).connect(nodes.comp);
    src.start(t, Math.random() * 1.5, 0.12);
  }

  function boom() {
    if (!enabled || !ctx) return;
    const t = ctx.currentTime;
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(92, t);
    o.frequency.exponentialRampToValueAtTime(27, t + 1.6);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.9, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 2.4);
    o.connect(g).connect(nodes.comp);
    o.start(t);
    o.stop(t + 2.5);

    const src = ctx.createBufferSource();
    src.buffer = nodes.noiseBuf;
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.setValueAtTime(2600, t);
    f.frequency.exponentialRampToValueAtTime(110, t + 2.2);
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(0.24, t + 0.03);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 2.6);
    src.connect(f).connect(ng).connect(nodes.comp);
    src.start(t, 0, 2.7);
  }

  return {
    get enabled() {
      return enabled;
    },
    async setEnabled(on) {
      if (on && !ctx && !build()) return false;
      enabled = on;
      if (!ctx) return on;
      if (on) {
        await ctx.resume();
        master.gain.setTargetAtTime(0.55, ctx.currentTime, 0.8);
      } else {
        master.gain.setTargetAtTime(0, ctx.currentTime, 0.25);
      }
      return on;
    },
    boom,
    update(dt, s) {
      if (!enabled || !ctx) return;
      const now = ctx.currentTime;
      const alive = 1 - s.entropy;
      const back = s.rewinding ? 1 : 0;
      nodes.droneFilter.frequency.setTargetAtTime(60 + 190 * alive * alive + 160 * back, now, 0.3);
      nodes.droneGain.gain.setTargetAtTime(0.05 + 0.2 * alive, now, 0.4);
      nodes.padGain.gain.setTargetAtTime(0.012 + 0.05 * alive * alive, now, 0.4);
      nodes.padFilter.frequency.setTargetAtTime(300 + 1500 * alive + 900 * back, now, 0.3);
      nodes.airGain.gain.setTargetAtTime(0.004 + 0.012 * alive, now, 0.5);
      const cents = -600 * s.entropy + 300 * back;
      for (const p of nodes.padOsc) p.o.detune.setTargetAtTime(p.base + cents, now, 0.5);

      const rate = Math.abs(s.flow) * (0.25 + 0.75 * alive);
      if (rate > 0.06 && s.entropy < 0.985) {
        tickClock += dt * rate;
        if (tickClock >= 1) {
          tickClock = 0;
          tick(s.flow >= 0);
        }
      } else {
        tickClock = 0.6;
      }
    },
  };
}
