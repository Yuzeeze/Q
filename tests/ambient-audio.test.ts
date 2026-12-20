import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ambientAudio,
  createAmbientAudioController,
  suggestedSoundForWeather,
} from '../src/services/ambientAudio.ts';

test('ambientAudio degrades gracefully headless, keeps stable snapshots, and maps weather', () => {
  const s1 = ambientAudio.getState();
  const s2 = ambientAudio.getState();
  assert.equal(s1, s2);
  assert.equal(s1.supported, false);
  assert.equal(s1.active, null);

  let notifications = 0;
  const unsub = ambientAudio.subscribe(() => {
    notifications += 1;
  });
  ambientAudio.setVolume(0.7);
  assert.equal(ambientAudio.getState().volume, 0.7);
  assert.equal(notifications, 1);
  ambientAudio.setVolume(0.7);
  assert.equal(notifications, 1);
  ambientAudio.setVolume(5);
  assert.equal(ambientAudio.getState().volume, 1);
  ambientAudio.setVolume(-2);
  assert.equal(ambientAudio.getState().volume, 0);
  ambientAudio.setVolume(Number.NaN);
  assert.equal(ambientAudio.getState().volume, 0);
  ambientAudio.setVolume(0.45);
  assert.equal(ambientAudio.play('rain'), false);
  ambientAudio.stop();
  ambientAudio.playFocusChime('bowl');
  unsub();

  assert.equal(suggestedSoundForWeather('rain'), 'rain');
  assert.equal(suggestedSoundForWeather('heavyRain'), 'rain');
  assert.equal(suggestedSoundForWeather('storm'), 'rain');
  assert.equal(suggestedSoundForWeather('wind'), 'wind');
  assert.equal(suggestedSoundForWeather('snow'), 'fireplace');
  assert.equal(suggestedSoundForWeather('clear'), null);
  assert.equal(suggestedSoundForWeather('cloudy'), null);
  assert.equal(suggestedSoundForWeather('fog'), null);
  assert.equal(suggestedSoundForWeather(undefined), null);
});

test('ambientAudio anchors fade-in/fade-out explicitly, handles partial-start errors, and cleans up nodes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  type ParamEvent = { op: 'cancel' | 'set' | 'linear' | 'exp' | 'hold'; value?: number; time: number };
  const masterEvents: ParamEvent[] = [];
  const oscTypes: string[] = [];
  let createdNodes = 0;
  let startedSources = 0;
  let stoppedNodes = 0;
  let disconnectedNodes = 0;
  let failOnStartCall = 0;
  let failOnLinearRamp = false;
  let activeCtx: FakeAudioContext | null = null;

  const makeParam = (initial = 0, log?: ParamEvent[]) => ({
    value: initial,
    cancelAndHoldAtTime(time: number) {
      log?.push({ op: 'hold', time });
      return this;
    },
    cancelScheduledValues(time: number) {
      log?.push({ op: 'cancel', time });
      return this;
    },
    setValueAtTime(value: number, time: number) {
      this.value = value;
      log?.push({ op: 'set', value, time });
      return this;
    },
    linearRampToValueAtTime(target: number, endTime: number) {
      if (failOnLinearRamp) throw new Error('ramp failure');
      log?.push({ op: 'linear', value: target, time: endTime });
      return this;
    },
    exponentialRampToValueAtTime(target: number, endTime: number) {
      log?.push({ op: 'exp', value: target, time: endTime });
      return this;
    },
  });

  const makeNode = () => {
    createdNodes += 1;
    let disconnected = false;
    return {
      connect() {},
      disconnect() {
        if (!disconnected) {
          disconnected = true;
          disconnectedNodes += 1;
        }
      },
    };
  };

  class FakeAudioContext {
    state: AudioContextState = 'running';
    sampleRate = 8000;
    currentTime = 1.0;
    gainCount = 0;
    destination = { connect() {}, disconnect() {} };
    constructor() {
      activeCtx = this;
    }
    resume() {
      this.state = 'running';
      return Promise.resolve();
    }
    suspend() {
      this.state = 'suspended';
      return Promise.resolve();
    }
    createGain() {
      this.gainCount += 1;
      const trackLog = this.gainCount === 1 ? masterEvents : undefined;
      return { ...makeNode(), gain: makeParam(1, trackLog) };
    }
    createBiquadFilter() {
      return { ...makeNode(), type: 'lowpass', frequency: makeParam(440), Q: makeParam(1), gain: makeParam(0) };
    }
    createBuffer(channels: number, length: number) {
      const arrays = Array.from({ length: channels }, () => new Float32Array(length));
      return { getChannelData: (idx: number) => arrays[idx] };
    }
    createBufferSource() {
      let stopped = false;
      return {
        ...makeNode(),
        buffer: null,
        loop: false,
        start() {
          startedSources += 1;
          if (failOnStartCall > 0 && startedSources === failOnStartCall) {
            throw new Error('source start failure');
          }
        },
        stop() {
          if (!stopped) {
            stopped = true;
            stoppedNodes += 1;
          }
        },
      };
    }
    createOscillator() {
      let stopped = false;
      const osc = {
        ...makeNode(),
        type: 'sine',
        frequency: makeParam(440),
        start() {
          startedSources += 1;
          oscTypes.push(osc.type);
        },
        stop() {
          if (!stopped) {
            stopped = true;
            stoppedNodes += 1;
          }
        },
      };
      return osc;
    }
  }

  const scope = globalThis as Record<string, unknown>;
  const prevAudioContext = scope.AudioContext;
  scope.AudioContext = FakeAudioContext;
  try {
    const controller = createAmbientAudioController();
    assert.equal(controller.getState().supported, true);
    assert.equal(controller.play('pink', 1), true);
    assert.equal(controller.getState().active, 'pink');

    // Never relies on unanchored cancelAndHoldAtTime in Chromium/Edge.
    assert.equal(masterEvents.some((e) => e.op === 'hold'), false);
    assert.deepEqual(masterEvents.slice(0, 4), [
      { op: 'set', value: 0, time: 1.0 },
      { op: 'cancel', time: 1.0 },
      { op: 'set', value: 0, time: 1.0 },
      { op: 'linear', value: 0.42, time: 1.4 },
    ]);

    // Mid-ramp interruption at t=1.2 anchors at exact interpolated 0.21 instead of jumping.
    assert.ok(activeCtx);
    (activeCtx as FakeAudioContext).currentTime = 1.2;
    controller.setVolume(0.5);
    const setAnchor = masterEvents.find((e) => e.op === 'set' && e.time === 1.2);
    assert.ok(setAnchor && Math.abs((setAnchor.value ?? 0) - 0.21) < 1e-6);

    // Post-ramp fade-out at t=2.0 explicitly anchors at settled gain before ramping to 0 at 2.3.
    (activeCtx as FakeAudioContext).currentTime = 2.0;
    controller.stop();
    assert.equal(controller.getState().active, null);
    const fadeAnchor = masterEvents.at(-2);
    const fadeEnd = masterEvents.at(-1);
    assert.equal(fadeAnchor?.op, 'set');
    assert.equal(fadeAnchor?.time, 2.0);
    assert.ok((fadeAnchor?.value ?? 0) > 0.1);
    assert.deepEqual(fadeEnd, { op: 'linear', value: 0, time: 2.3 });

    // Switch through all 6 presets + harmonic sine chimes.
    for (const preset of ['rain', 'wind', 'fireplace', 'pink', 'brown', 'cafe'] as const) {
      assert.equal(controller.play(preset), true);
      assert.equal(controller.getState().active, preset);
    }
    controller.stop();
    controller.playFocusChime('bowl');
    controller.playFocusChime('bell');
    controller.playFocusChime('soft');
    assert.ok(oscTypes.length > 0 && oscTypes.every((kind) => kind === 'sine'));

    t.mock.timers.tick(4000);
    assert.equal(disconnectedNodes, createdNodes);
    assert.equal(stoppedNodes, startedSources);

    // Partial failure inside buildVoice (2nd source.start throws) must dispose already-created nodes.
    const beforeCreated = createdNodes;
    const beforeDisconnected = disconnectedNodes;
    failOnStartCall = startedSources + 2;
    assert.equal(controller.play('rain'), false);
    assert.equal(controller.getState().active, null);
    assert.equal(disconnectedNodes - beforeDisconnected, createdNodes - beforeCreated);
    failOnStartCall = 0;

    // Failure during post-build rampTo must dispose the newly built voice immediately.
    const beforeRampCreated = createdNodes;
    const beforeRampDisconnected = disconnectedNodes;
    failOnLinearRamp = true;
    assert.equal(controller.play('brown'), false);
    assert.equal(controller.getState().active, null);
    assert.equal(disconnectedNodes - beforeRampDisconnected, createdNodes - beforeRampCreated);
    failOnLinearRamp = false;
  } finally {
    if (prevAudioContext === undefined) {
      delete scope.AudioContext;
    } else {
      scope.AudioContext = prevAudioContext;
    }
  }
});

