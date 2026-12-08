import * as THREE from 'three';
import { state, QUALITY } from './state.js';
import { createBackground } from './background.js';
import { createDisk } from './disk.js';
import { createHole } from './hole.js';
import { createEnvironment } from './env.js';
import { createRings } from './rings.js';
import { createStreams } from './streams.js';
import { createPostFX } from './postfx.js';
import { createControls } from './controls.js';
import { createAudio } from './audio.js';
import { createUI } from './ui.js';

function fail(err) {
  console.error(err);
  const el = document.getElementById('fallback');
  if (el) {
    el.style.display = 'flex';
    el.insertAdjacentHTML(
      'beforeend',
      `<br><small style="opacity:.5;letter-spacing:.08em">${String(err && err.message ? err.message : err).slice(0, 240)}</small>`
    );
  }
  document.getElementById('veil')?.classList.add('clear');
}

function init() {
  const canvas = document.getElementById('stage');
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    powerPreference: 'high-performance',
    stencil: false,
  });
  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const gpuName = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '';
  const software = /swiftshader|llvmpipe|software|basic render/i.test(gpuName);
  const low = QUALITY === 'low' || (software && QUALITY !== 'high');
  const locked = QUALITY === 'low' || QUALITY === 'high';

  const DISK_COUNT = low ? 90000 : 260000;
  const STREAM_COUNT = low ? 15000 : 30000;
  const basePR = low ? 1 : Math.min(window.devicePixelRatio || 1, 2);
  let level = low ? 3 : 0;
  state.quality = low ? 0.3 : 1;

  renderer.localClippingEnabled = true;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.setClearColor(0x000000, 1);
  renderer.setPixelRatio(basePR);

  const backScene = new THREE.Scene();
  const frontScene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 2500);

  const sun = new THREE.PointLight(0xffc890, 420, 0, 2);
  backScene.add(sun);
  frontScene.add(sun.clone());

  const envMap = createEnvironment(renderer);
  const background = createBackground(renderer, { cubeSize: low ? 384 : 1024, starCount: low ? 9000 : 15000 });
  const disk = createDisk({ count: DISK_COUNT });
  const streams = createStreams({ count: STREAM_COUNT, moteCount: low ? 2600 : 5200 });
  const rings = createRings(envMap);
  const hole = createHole();

  backScene.add(background.group, disk.back, streams.back, rings.back);
  frontScene.add(disk.front, streams.front, rings.front, hole.occluder);

  // the lens quad is the first thing drawn in the front scene: it paints the lensed sky and the shadow
  const lensQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), hole.lens);
  lensQuad.frustumCulled = false;
  lensQuad.renderOrder = -1000;
  frontScene.add(lensQuad);

  const postfx = createPostFX(renderer, camera, backScene, frontScene);
  const audio = createAudio();

  function setRewind(on) {
    if (state.rewinding === on) return;
    state.rewinding = on;
  }

  function collapse() {
    state.pulse = 0;
    state.entropy = Math.min(1, state.entropy + 0.035);
    audio.boom();
  }

  const controls = createControls(camera, canvas, { onPulse: collapse, onRewind: () => {} });

  const ui = createUI({
    onScrub(v) {
      state.entropy = v;
      state.auto = false;
    },
    onToggleSound: async () => {
      const on = await audio.setEnabled(!audio.enabled);
      ui.setSound(on);
    },
    onToggleAuto() {
      state.auto = !state.auto;
    },
    onToggleHud() {
      ui.toggleHud();
    },
  });

  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.code === 'Space') {
      e.preventDefault();
      setRewind(true);
    } else if (e.key === 'a' || e.key === 'A') {
      state.auto = !state.auto;
    } else if (e.key === 'm' || e.key === 'M') {
      audio.setEnabled(!audio.enabled).then((on) => ui.setSound(on));
    } else if (e.key === 'h' || e.key === 'H') {
      ui.toggleHud();
    } else if (e.key === 'ArrowRight') {
      state.auto = false;
      state.entropy = Math.min(1, state.entropy + 0.02);
    } else if (e.key === 'ArrowLeft') {
      state.auto = false;
      state.entropy = Math.max(0, state.entropy - 0.02);
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') setRewind(false);
  });
  window.addEventListener('blur', () => setRewind(false));

  let width = 1;
  let height = 1;
  function resize() {
    width = window.innerWidth;
    height = window.innerHeight;
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    postfx.setSize(width, height, renderer.getPixelRatio());
  }
  window.addEventListener('resize', resize);

  const PR_STEPS = [1, 0.8, 0.65, 0.5];
  const COUNT_STEPS = [1, 0.7, 0.45, 0.3];
  function applyLevel() {
    const pr = Math.max(0.5, basePR * PR_STEPS[level]);
    renderer.setPixelRatio(pr);
    renderer.setSize(width, height, false);
    postfx.setSize(width, height, pr);
    disk.setCount(DISK_COUNT * COUNT_STEPS[level]);
    streams.setCount(STREAM_COUNT * COUNT_STEPS[level]);
    state.quality = COUNT_STEPS[level];
  }
  resize();
  applyLevel();

  const perf = { frames: 0, acc: 0 };
  function adapt(rawDt) {
    if (locked || state.clock < 3 || document.hidden) return;
    perf.frames++;
    perf.acc += rawDt;
    if (perf.frames < 80) return;
    const avg = perf.acc / perf.frames;
    perf.frames = 0;
    perf.acc = 0;
    if (avg > 0.036 && level < 3) {
      level++;
      applyLevel();
    }
  }

  let last = performance.now();
  let firstFrame = true;
  function frame(now) {
    requestAnimationFrame(frame);
    const rawDt = (now - last) / 1000;
    last = now;
    const dt = Math.min(0.05, Math.max(0, rawDt));
    adapt(rawDt);

    if (state.rewinding) state.entropy = Math.max(0, state.entropy - dt * 0.24);
    else if (state.auto) state.entropy = Math.min(1, state.entropy + dt * state.autoRate);
    if (state.pulse < 1) state.pulse = Math.min(1, state.pulse + dt / 2.8);

    // time itself slows as the end approaches; holding rewind runs it backwards
    const forward = THREE.MathUtils.lerp(1, 0.2, THREE.MathUtils.smoothstep(state.entropy, 0.55, 1));
    const target = state.rewinding ? -3.2 : forward;
    state.flow += (target - state.flow) * (1 - Math.exp(-dt * 4));
    const dtScene = dt * state.flow;
    state.time += dtScene;
    state.clock += dt;

    controls.update(dt);
    camera.updateMatrixWorld();

    const scale = renderer.domElement.height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    const e = state.entropy;
    const light = 70 + 420 * Math.pow(1 - e, 2) + (state.pulse < 1 ? Math.pow(1 - state.pulse, 2) * 520 : 0);
    sun.intensity = light;
    frontScene.children.forEach((c) => {
      if (c.isPointLight) c.intensity = light;
    });
    sun.color.setRGB(1, 0.78 - 0.2 * e, 0.56 + 0.3 * e);

    background.update(camera, renderer.getPixelRatio());
    disk.update(camera, scale);
    hole.update(camera, camera.aspect);
    streams.update(camera, scale, hole.screen);
    rings.update(dtScene, camera);
    hole.lens.uniforms.tDiffuse.value = postfx.scenePass.rtBack.texture;
    postfx.final.uniforms.uHole.value.set(hole.screen.x, hole.screen.y, hole.screen.r);
    postfx.render(dt);
    audio.update(dt, state);
    ui.update();

    if (firstFrame) {
      firstFrame = false;
      ui.reveal();
    }
  }
  requestAnimationFrame(frame);

  window.__eot = { state, camera, renderer, postfx, controls, disk, rings, audio };
}

try {
  init();
} catch (err) {
  fail(err);
}
