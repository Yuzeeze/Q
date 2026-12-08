import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { state, DISK } from './state.js';

const HOME_DISTANCE = 35;
const START_DISTANCE = 70;
const HOLD_MS = 260;
const CLICK_MS = 420;

export function createControls(camera, dom, { onPulse, onRewind }) {
  const controls = new OrbitControls(camera, dom);
  controls.enableDamping = true;
  controls.dampingFactor = 0.055;
  controls.enablePan = false;
  controls.rotateSpeed = 0.5;
  controls.zoomSpeed = 0.75;
  controls.minDistance = 9;
  controls.maxDistance = 90;
  controls.minPolarAngle = 0.12;
  controls.maxPolarAngle = Math.PI - 0.12;
  controls.autoRotateSpeed = 0.2;
  controls.target.set(0, 0, 0);

  camera.position.setFromSphericalCoords(START_DISTANCE, Math.PI / 2 - 0.4, 0.42);
  controls.update();

  let intro = 0;
  let introActive = true;
  let idle = 0;
  let press = null;
  let heatTarget = 0;
  const ndc = new THREE.Vector2();
  const ray = new THREE.Raycaster();
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const hit = new THREE.Vector3();

  function toNdc(e, out) {
    const rect = dom.getBoundingClientRect();
    out.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    return out;
  }

  function holeRadiusNdc() {
    const dist = camera.position.length();
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
    return DISK.shadow / (dist * tanHalf);
  }

  function overHole(p) {
    const aspect = dom.clientWidth / Math.max(1, dom.clientHeight);
    return Math.hypot(p.x * aspect, p.y) < holeRadiusNdc() * 1.35;
  }

  function trackPointer(e) {
    toNdc(e, ndc);
    state.pointer.copy(ndc);
    ray.setFromCamera(ndc, camera);
    const onDisk =
      ray.ray.intersectPlane(plane, hit) !== null &&
      hit.length() > DISK.inner * 0.85 &&
      hit.length() < DISK.outer * 1.05;
    if (onDisk) state.pointerLocal.copy(hit);
    heatTarget = onDisk ? 1 : 0;
    dom.classList.toggle('aim', overHole(ndc));
  }

  function setRewind(on) {
    if (state.rewinding === on) return;
    state.rewinding = on;
    onRewind?.(on);
  }

  dom.addEventListener('pointerdown', (e) => {
    press = { x: e.clientX, y: e.clientY, t: performance.now(), moved: false };
    introActive = false;
    idle = 0;
    dom.classList.add('dragging');
    trackPointer(e);
  });

  dom.addEventListener('pointermove', (e) => {
    if (press && !press.moved && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 6) press.moved = true;
    if (press) idle = 0;
    trackPointer(e);
  });

  function release(e) {
    if (!press) return;
    const held = performance.now() - press.t;
    const wasRewind = state.rewinding;
    const click = !press.moved && held < CLICK_MS && !wasRewind && e.type === 'pointerup';
    press = null;
    dom.classList.remove('dragging');
    setRewind(false);
    if (click) {
      toNdc(e, ndc);
      if (overHole(ndc)) onPulse?.();
    }
  }
  dom.addEventListener('pointerup', release);
  dom.addEventListener('pointercancel', release);
  dom.addEventListener('pointerleave', () => {
    heatTarget = 0;
    dom.classList.remove('aim');
  });
  dom.addEventListener('wheel', () => {
    introActive = false;
    idle = 0;
  }, { passive: true });

  return {
    controls,
    cancelIntro() {
      introActive = false;
    },
    update(dt) {
      if (introActive) {
        intro = Math.min(1, intro + dt / 10);
        const k = 1 - Math.pow(1 - intro, 3);
        camera.position.setLength(THREE.MathUtils.lerp(START_DISTANCE, HOME_DISTANCE, k));
        if (intro >= 1) introActive = false;
      }
      if (press) {
        idle = 0;
        if (!press.moved && !state.rewinding && performance.now() - press.t > HOLD_MS) setRewind(true);
      } else {
        idle += dt;
      }
      controls.autoRotate = idle > 5 && !state.rewinding;
      controls.update();
      state.pointerHeat += (heatTarget - state.pointerHeat) * (1 - Math.exp(-dt * 5));
    },
  };
}
