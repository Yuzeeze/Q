export const ambientSoundIds = ['rain', 'wind', 'fireplace', 'pink', 'brown', 'cafe'] as const;
export type AmbientSoundId = typeof ambientSoundIds[number];
export const ambientSoundLabels: Record<AmbientSoundId, string> = {
  rain: '细雨',
  wind: '微风',
  fireplace: '炉火',
  pink: '粉红噪音',
  brown: '深沉棕噪',
  cafe: '咖啡馆',
};

export type FocusChimeKind = 'bell' | 'bowl' | 'soft';

export type AmbientAudioState = {
  readonly active: AmbientSoundId | null;
  readonly volume: number;
  readonly supported: boolean;
};

export type AmbientAudioController = {
  play: (sound: AmbientSoundId, volume?: number) => boolean;
  stop: () => void;
  setVolume: (volume: number) => void;
  getState: () => AmbientAudioState;
  subscribe: (listener: () => void) => () => void;
  suggestedSoundForWeather: (condition?: string) => AmbientSoundId | null;
  playFocusChime: (kind?: FocusChimeKind) => void;
};

type AudioContextCtor = new () => AudioContext;

type SoundVoice = {
  gain: GainNode;
  rampTo: (now: number, target: number, durationSeconds: number) => void;
  dispose: () => void;
};

type FadingEntry = {
  voice: SoundVoice;
  timer: ReturnType<typeof setTimeout>;
};

const DEFAULT_VOLUME = 0.45;
const FADE_IN_SECONDS = 0.4;
const FADE_OUT_SECONDS = 0.3;
const VOLUME_RAMP_SECONDS = 0.06;
const DISPOSE_BUFFER_MS = 40;
const MAX_FADING_VOICES = 2;
const MASTER_AMBIENT_SCALE = 0.42;

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (typeof globalThis === 'undefined') return null;
  const scope = globalThis as typeof globalThis & { webkitAudioContext?: AudioContextCtor };
  if (typeof scope.AudioContext === 'function') return scope.AudioContext;
  if (typeof scope.webkitAudioContext === 'function') return scope.webkitAudioContext;
  return null;
}

function clampVolume(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return Math.round(value * 1000) / 1000;
}

function perceptualAmbientGain(volume: number): number {
  if (volume <= 0) return 0;
  return Math.pow(volume, 1.8) * MASTER_AMBIENT_SCALE;
}

type GainRampState = {
  startTime: number;
  startValue: number;
  endTime: number;
  endValue: number;
};

function evaluateRamp(state: GainRampState, now: number): number {
  if (!Number.isFinite(now) || now <= state.startTime) return state.startValue;
  if (now >= state.endTime || state.endTime <= state.startTime) return state.endValue;
  const ratio = (now - state.startTime) / (state.endTime - state.startTime);
  return state.startValue + (state.endValue - state.startValue) * ratio;
}

function scheduleAnchoredLinearRamp(
  param: AudioParam,
  state: GainRampState,
  now: number,
  target: number,
  durationSeconds: number,
): GainRampState {
  const safeNow = Number.isFinite(now) ? Math.max(0, now) : 0;
  const startValue = Math.max(0, evaluateRamp(state, safeNow));
  const endValue = Number.isFinite(target) ? Math.max(0, target) : 0;
  const endTime = safeNow + Math.max(0.005, durationSeconds);
  // Always insert an explicit setValueAtTime anchor at safeNow; Chromium/Edge's
  // cancelAndHoldAtTime does not add an anchor when no automation spans safeNow.
  param.cancelScheduledValues(safeNow);
  param.setValueAtTime(startValue, safeNow);
  param.linearRampToValueAtTime(endValue, endTime);
  return { startTime: safeNow, startValue, endTime, endValue };
}

function safeStopNode(node: AudioScheduledSourceNode): void {
  try {
    node.stop();
  } catch {
    // Node may have already ended or never started.
  }
}

function safeDisconnect(node: AudioNode): void {
  try {
    node.disconnect();
  } catch {
    // Node may already be disconnected.
  }
}

function createSampleGenerator(kind: 'white' | 'pink' | 'brown' | 'crackle'): () => number {
  if (kind === 'white') {
    return () => Math.random() * 2 - 1;
  }
  if (kind === 'pink') {
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    return () => {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      const sample = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
      b6 = white * 0.115926;
      return Math.tanh(sample);
    };
  }
  if (kind === 'brown') {
    let last = 0;
    return () => {
      const white = Math.random() * 2 - 1;
      last = (last + 0.02 * white) / 1.02;
      return Math.tanh(last * 3.1);
    };
  }
  // Sparse soft ember crackle micro-bursts (zero timers needed when looped at coprime durations).
  let decay = 0;
  return () => {
    if (Math.random() < 0.00045) {
      const amp = (0.18 + Math.random() * 0.65) * (Math.random() < 0.5 ? -1 : 1);
      decay += amp;
    }
    const sample = Math.tanh(decay);
    decay *= 0.84;
    return sample;
  };
}

function createNoiseBuffer(
  ctx: AudioContext,
  seconds: number,
  kind: 'white' | 'pink' | 'brown' | 'crackle',
): AudioBuffer {
  const sampleRate = Math.max(8000, ctx.sampleRate || 44100);
  const length = Math.max(1024, Math.floor(sampleRate * seconds));
  const channels = 2;
  const buffer = ctx.createBuffer(channels, length, sampleRate);
  const fadeSamples = Math.min(2048, Math.floor(sampleRate * 0.05), Math.floor(length / 4));

  for (let ch = 0; ch < channels; ch += 1) {
    const data = buffer.getChannelData(ch);
    const nextSample = createSampleGenerator(kind);
    for (let i = 0; i < length; i += 1) {
      data[i] = nextSample();
    }
    // Equal-power overlap-add tail onto head so data[length - 1] flows seamlessly into data[0].
    for (let i = 0; i < fadeSamples; i += 1) {
      const tailSample = nextSample();
      const angle = (i / fadeSamples) * (Math.PI / 2);
      data[i] = data[i] * Math.sin(angle) + tailSample * Math.cos(angle);
    }
  }
  return buffer;
}

function buildVoice(ctx: AudioContext, sound: AmbientSoundId): SoundVoice {
  const nodes: AudioNode[] = [];
  const sources: AudioScheduledSourceNode[] = [];
  let disposed = false;

  const track = <T extends AudioNode>(node: T): T => {
    nodes.push(node);
    return node;
  };

  const addLoop = (seconds: number, kind: 'white' | 'pink' | 'brown' | 'crackle'): AudioBufferSourceNode => {
    const src = ctx.createBufferSource();
    src.buffer = createNoiseBuffer(ctx, seconds, kind);
    src.loop = true;
    sources.push(src);
    nodes.push(src);
    return src;
  };

  const addLfo = (hz: number, depth: number, target: AudioParam): void => {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = hz;
    const modGain = track(ctx.createGain());
    modGain.gain.value = depth;
    osc.connect(modGain);
    modGain.connect(target);
    sources.push(osc);
    nodes.push(osc);
  };

  const addFilter = (type: BiquadFilterType, frequency: number, q: number, gainDb = 0): BiquadFilterNode => {
    const filter = track(ctx.createBiquadFilter());
    filter.type = type;
    filter.frequency.value = frequency;
    filter.Q.value = q;
    if (gainDb !== 0) filter.gain.value = gainDb;
    return filter;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const src of sources) safeStopNode(src);
    for (const node of nodes) safeDisconnect(node);
    sources.length = 0;
    nodes.length = 0;
  };

  let master: GainNode;
  const startAt = Number.isFinite(ctx.currentTime) ? Math.max(0, ctx.currentTime) : 0;
  try {
    master = track(ctx.createGain());
    master.gain.setValueAtTime(0, startAt);

    if (sound === 'pink') {
      const src = addLoop(4.0, 'pink');
      const hp = addFilter('highpass', 55, 0.5);
      const lp = addFilter('lowpass', 4200, 0.5);
      src.connect(hp);
      hp.connect(lp);
      lp.connect(master);
    } else if (sound === 'brown') {
      const src = addLoop(4.0, 'brown');
      const lp = addFilter('lowpass', 820, 0.6);
      const trim = track(ctx.createGain());
      trim.gain.value = 1.15;
      src.connect(lp);
      lp.connect(trim);
      trim.connect(master);
    } else if (sound === 'rain') {
      const body = addLoop(4.2, 'pink');
      const bodyBp = addFilter('bandpass', 1050, 0.42);
      const bodyShelf = addFilter('highshelf', 4800, 0.7, -5);
      const bodyGain = track(ctx.createGain());
      bodyGain.gain.value = 0.85;
      body.connect(bodyBp);
      bodyBp.connect(bodyShelf);
      bodyShelf.connect(bodyGain);
      bodyGain.connect(master);

      const drizzle = addLoop(3.1, 'white');
      const drizzleBp = addFilter('bandpass', 3200, 0.85);
      const drizzleGain = track(ctx.createGain());
      drizzleGain.gain.value = 0.14;
      addLfo(0.08, 0.04, drizzleGain.gain);
      drizzle.connect(drizzleBp);
      drizzleBp.connect(drizzleGain);
      drizzleGain.connect(master);

      const lowWash = addLoop(4.9, 'brown');
      const lowLp = addFilter('lowpass', 340, 0.5);
      const lowGain = track(ctx.createGain());
      lowGain.gain.value = 0.32;
      lowWash.connect(lowLp);
      lowLp.connect(lowGain);
      lowGain.connect(master);
    } else if (sound === 'wind') {
      const gustA = addLoop(4.3, 'pink');
      const bpA = addFilter('bandpass', 300, 1.7);
      const gainA = track(ctx.createGain());
      gainA.gain.value = 0.62;
      addLfo(0.07, 130, bpA.frequency);
      addLfo(0.05, 0.18, gainA.gain);
      gustA.connect(bpA);
      bpA.connect(gainA);
      gainA.connect(master);

      const gustB = addLoop(3.7, 'brown');
      const bpB = addFilter('bandpass', 520, 2.1);
      const gainB = track(ctx.createGain());
      gainB.gain.value = 0.45;
      addLfo(0.11, 180, bpB.frequency);
      gustB.connect(bpB);
      bpB.connect(gainB);
      gainB.connect(master);
    } else if (sound === 'fireplace') {
      const rumble = addLoop(4.5, 'brown');
      const rumbleLp = addFilter('lowpass', 240, 0.65);
      const rumbleGain = track(ctx.createGain());
      rumbleGain.gain.value = 0.95;
      addLfo(0.32, 0.14, rumbleGain.gain);
      rumble.connect(rumbleLp);
      rumbleLp.connect(rumbleGain);
      rumbleGain.connect(master);

      // Two coprime-duration crackle loops avoid audible periodicity without timers.
      const crackleA = addLoop(3.7, 'crackle');
      const crackleBpA = addFilter('bandpass', 1850, 1.15);
      const crackleGainA = track(ctx.createGain());
      crackleGainA.gain.value = 0.36;
      crackleA.connect(crackleBpA);
      crackleBpA.connect(crackleGainA);
      crackleGainA.connect(master);

      const crackleB = addLoop(5.3, 'crackle');
      const crackleBpB = addFilter('bandpass', 2900, 1.6);
      const crackleGainB = track(ctx.createGain());
      crackleGainB.gain.value = 0.22;
      crackleB.connect(crackleBpB);
      crackleBpB.connect(crackleGainB);
      crackleGainB.connect(master);
    } else {
      // 'cafe': warm room tone + gentle formant-shaped distant chatter + soft air shimmer.
      const room = addLoop(4.4, 'brown');
      const roomLp = addFilter('lowpass', 300, 0.6);
      const roomGain = track(ctx.createGain());
      roomGain.gain.value = 0.65;
      room.connect(roomLp);
      roomLp.connect(roomGain);
      roomGain.connect(master);

      const murmurLow = addLoop(3.9, 'pink');
      const formantA = addFilter('bandpass', 470, 1.35);
      const gainA = track(ctx.createGain());
      gainA.gain.value = 0.34;
      addLfo(0.13, 0.08, gainA.gain);
      addLfo(0.09, 65, formantA.frequency);
      murmurLow.connect(formantA);
      formantA.connect(gainA);
      gainA.connect(master);

      const murmurMid = addLoop(5.1, 'pink');
      const formantB = addFilter('bandpass', 1120, 1.6);
      const gainB = track(ctx.createGain());
      gainB.gain.value = 0.2;
      addLfo(0.19, 0.06, gainB.gain);
      addLfo(0.14, 140, formantB.frequency);
      murmurMid.connect(formantB);
      formantB.connect(gainB);
      gainB.connect(master);

      const air = addLoop(4.1, 'crackle');
      const airBp = addFilter('bandpass', 2400, 2.2);
      const airGain = track(ctx.createGain());
      airGain.gain.value = 0.06;
      air.connect(airBp);
      airBp.connect(airGain);
      airGain.connect(master);
    }

    master.connect(ctx.destination);
    for (const src of sources) {
      src.start(startAt);
    }
  } catch (error) {
    dispose();
    throw error;
  }

  let rampState: GainRampState = {
    startTime: startAt,
    startValue: 0,
    endTime: startAt,
    endValue: 0,
  };

  return {
    gain: master,
    rampTo(now, target, durationSeconds) {
      if (disposed) return;
      rampState = scheduleAnchoredLinearRamp(master.gain, rampState, now, target, durationSeconds);
    },
    dispose,
  };
}

export function suggestedSoundForWeather(condition?: string): AmbientSoundId | null {
  switch (condition) {
    case 'rain':
    case 'heavyRain':
    case 'storm':
      return 'rain';
    case 'wind':
      return 'wind';
    case 'snow':
      return 'fireplace';
    default:
      return null;
  }
}

export function createAmbientAudioController(): AmbientAudioController {
  let ctx: AudioContext | null = null;
  let activeSound: AmbientSoundId | null = null;
  let currentVolume = DEFAULT_VOLUME;
  let activeVoice: SoundVoice | null = null;
  let activeChimeCount = 0;
  const fadingVoices = new Set<FadingEntry>();
  const listeners = new Set<() => void>();

  let snapshot: AmbientAudioState = Object.freeze({
    active: activeSound,
    volume: currentVolume,
    supported: resolveAudioContextCtor() !== null,
  });

  function updateSnapshot(): void {
    const supported = resolveAudioContextCtor() !== null;
    if (
      snapshot.active === activeSound
      && snapshot.volume === currentVolume
      && snapshot.supported === supported
    ) {
      return;
    }
    snapshot = Object.freeze({
      active: activeSound,
      volume: currentVolume,
      supported,
    });
    for (const listener of listeners) {
      listener();
    }
  }

  function ensureContext(): AudioContext | null {
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return null;
    if (!ctx || ctx.state === 'closed') {
      try {
        ctx = new Ctor();
      } catch {
        ctx = null;
        return null;
      }
    }
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void Promise.resolve(ctx.resume()).catch(() => {});
    }
    return ctx;
  }

  function maybeSuspendIfIdle(): void {
    if (!ctx || activeVoice !== null || fadingVoices.size > 0 || activeChimeCount > 0) return;
    if (ctx.state === 'running' && typeof ctx.suspend === 'function') {
      void Promise.resolve(ctx.suspend()).catch(() => {});
    }
  }

  function disposeFadingEntry(entry: FadingEntry): void {
    if (!fadingVoices.has(entry)) return;
    fadingVoices.delete(entry);
    clearTimeout(entry.timer);
    entry.voice.dispose();
    maybeSuspendIfIdle();
  }

  function fadeOutAndDispose(voice: SoundVoice, audioCtx: AudioContext | null): void {
    while (fadingVoices.size >= MAX_FADING_VOICES) {
      const oldest = fadingVoices.values().next().value;
      if (!oldest) break;
      disposeFadingEntry(oldest);
    }

    if (audioCtx && audioCtx.state !== 'closed') {
      try {
        voice.rampTo(audioCtx.currentTime, 0, FADE_OUT_SECONDS);
      } catch {
        voice.dispose();
        maybeSuspendIfIdle();
        return;
      }
      const entry: FadingEntry = {
        voice,
        timer: setTimeout(() => disposeFadingEntry(entry), Math.ceil(FADE_OUT_SECONDS * 1000) + DISPOSE_BUFFER_MS),
      };
      fadingVoices.add(entry);
      return;
    }

    voice.dispose();
    maybeSuspendIfIdle();
  }

  const play = (sound: AmbientSoundId, volume?: number): boolean => {
    if (typeof volume === 'number' && Number.isFinite(volume)) {
      currentVolume = clampVolume(volume);
    }
    const audioCtx = ensureContext();
    if (!audioCtx) {
      activeSound = null;
      updateSnapshot();
      return false;
    }

    const targetGain = perceptualAmbientGain(currentVolume);
    if (activeSound === sound && activeVoice) {
      activeVoice.rampTo(audioCtx.currentTime, targetGain, VOLUME_RAMP_SECONDS);
      updateSnapshot();
      return true;
    }

    const previous = activeVoice;
    activeVoice = null;
    if (previous) {
      fadeOutAndDispose(previous, audioCtx);
    }

    let nextVoice: SoundVoice | null = null;
    try {
      nextVoice = buildVoice(audioCtx, sound);
      nextVoice.rampTo(audioCtx.currentTime, targetGain, FADE_IN_SECONDS);
      activeVoice = nextVoice;
      activeSound = sound;
      updateSnapshot();
      return true;
    } catch {
      nextVoice?.dispose();
      activeVoice = null;
      activeSound = null;
      updateSnapshot();
      maybeSuspendIfIdle();
      return false;
    }
  };

  const stop = (): void => {
    const previous = activeVoice;
    activeVoice = null;
    activeSound = null;
    if (previous) {
      fadeOutAndDispose(previous, ctx);
    } else {
      maybeSuspendIfIdle();
    }
    updateSnapshot();
  };

  const setVolume = (volume: number): void => {
    if (!Number.isFinite(volume)) return;
    const clamped = clampVolume(volume);
    if (clamped === currentVolume) return;
    currentVolume = clamped;
    if (activeVoice && ctx && ctx.state !== 'closed') {
      activeVoice.rampTo(ctx.currentTime, perceptualAmbientGain(currentVolume), VOLUME_RAMP_SECONDS);
    }
    updateSnapshot();
  };

  const getState = (): AmbientAudioState => {
    const supported = resolveAudioContextCtor() !== null;
    if (snapshot.supported !== supported) {
      snapshot = Object.freeze({
        active: activeSound,
        volume: currentVolume,
        supported,
      });
    }
    return snapshot;
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const playFocusChime = (kind: FocusChimeKind = 'bowl'): void => {
    const audioCtx = ensureContext();
    if (!audioCtx) return;

    type PartialSpec = { freq: number; ratio: number; delay: number; attack: number; decay: number };
    const partials: readonly PartialSpec[] = kind === 'bell'
      ? [
          { freq: 528, ratio: 0.5, delay: 0, attack: 0.015, decay: 1.8 },
          { freq: 1056, ratio: 0.22, delay: 0, attack: 0.012, decay: 1.2 },
          { freq: 1584, ratio: 0.1, delay: 0, attack: 0.01, decay: 0.85 },
          { freq: 792, ratio: 0.34, delay: 0.22, attack: 0.018, decay: 1.7 },
          { freq: 1584, ratio: 0.12, delay: 0.22, attack: 0.014, decay: 1.0 },
        ]
      : kind === 'soft'
        ? [
            { freq: 392, ratio: 0.48, delay: 0, attack: 0.03, decay: 0.95 },
            { freq: 784, ratio: 0.09, delay: 0, attack: 0.025, decay: 0.55 },
            { freq: 523.25, ratio: 0.52, delay: 0.18, attack: 0.03, decay: 1.25 },
            { freq: 1046.5, ratio: 0.1, delay: 0.18, attack: 0.025, decay: 0.7 },
          ]
        : [
            // 'bowl': warm singing bowl with gentle harmonic beating.
            { freq: 432, ratio: 0.45, delay: 0, attack: 0.045, decay: 2.8 },
            { freq: 434.4, ratio: 0.24, delay: 0, attack: 0.055, decay: 2.5 },
            { freq: 864, ratio: 0.16, delay: 0, attack: 0.035, decay: 1.9 },
            { freq: 1296, ratio: 0.08, delay: 0.01, attack: 0.03, decay: 1.3 },
            { freq: 1760, ratio: 0.035, delay: 0.015, attack: 0.025, decay: 0.85 },
          ];

    const nodes: AudioNode[] = [];
    const oscillators: OscillatorNode[] = [];
    let cleaned = false;
    const chimePeak = 0.14 + Math.max(0.2, currentVolume) * 0.12;
    const now = audioCtx.currentTime;
    let maxEnd = 0;

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      for (const osc of oscillators) safeStopNode(osc);
      for (const node of nodes) safeDisconnect(node);
      oscillators.length = 0;
      nodes.length = 0;
      activeChimeCount = Math.max(0, activeChimeCount - 1);
      maybeSuspendIfIdle();
    };

    try {
      const bus = audioCtx.createGain();
      bus.gain.value = chimePeak;
      bus.connect(audioCtx.destination);
      nodes.push(bus);

      for (const part of partials) {
        const osc = audioCtx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = part.freq;
        const env = audioCtx.createGain();
        const start = now + part.delay;
        const peakAt = start + part.attack;
        const tailAt = peakAt + part.decay;
        const stopAt = tailAt + 0.03;

        env.gain.setValueAtTime(0, start);
        env.gain.linearRampToValueAtTime(part.ratio, peakAt);
        env.gain.exponentialRampToValueAtTime(0.0001, tailAt);
        env.gain.linearRampToValueAtTime(0, stopAt);

        osc.connect(env);
        env.connect(bus);
        osc.start(start);
        osc.stop(stopAt + 0.01);

        oscillators.push(osc);
        nodes.push(osc, env);
        maxEnd = Math.max(maxEnd, part.delay + part.attack + part.decay + 0.05);
      }

      activeChimeCount += 1;
      setTimeout(cleanup, Math.ceil(maxEnd * 1000) + DISPOSE_BUFFER_MS);
    } catch {
      for (const osc of oscillators) safeStopNode(osc);
      for (const node of nodes) safeDisconnect(node);
    }
  };

  return {
    play,
    stop,
    setVolume,
    getState,
    subscribe,
    suggestedSoundForWeather,
    playFocusChime,
  };
}

export const ambientAudio: AmbientAudioController = createAmbientAudioController();

export function playFocusChime(kind?: FocusChimeKind): void {
  ambientAudio.playFocusChime(kind);
}
