import * as THREE from 'three';
import { state, DISK } from './state.js';

const LENS_VERT = /* glsl */ `
varying vec2 vUv;
void main(){
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

// Gravitational lensing of everything behind the hole, plus the shadow and its photon ring.
const LENS_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D tDiffuse;
uniform vec2 uCenter;
uniform float uRadius, uAspect, uEntropy, uBeam, uPulse, uTime;
uniform vec3 uPhoton;

void main(){
  vec2 d = vUv - uCenter;
  vec2 dd = vec2(d.x * uAspect, d.y);
  float r = length(dd);
  float R = uRadius;
  vec3 col;
  if (r < R) {
    col = vec3(0.0);
  } else {
    // light bends around the hole: sample the scene from a point pulled toward it
    float f = 1.0 - (R * R) / (r * r);
    col = texture2D(tDiffuse, uCenter + d * f).rgb;
  }

  float x = (r - R) / R;
  float dir = dd.x / max(r, 1e-5);
  float beam = 1.0 + 0.75 * uBeam * dir;
  float thin = exp(-pow(x / 0.022, 2.0));
  float wide = exp(-pow(x / 0.10, 2.0));
  float shimmer = 0.9 + 0.1 * sin(atan(dd.y, dd.x) * 7.0 + uTime * 0.7);
  col += uPhoton * (thin * 1.7 + wide * 0.22) * beam * shimmer * step(R * 0.985, r);

  // collapse pulse: a shell of light racing outward from the horizon
  if (uPulse < 0.999) {
    float front = R * (1.0 + uPulse * 11.0);
    float shell = exp(-pow((r - front) / (R * (0.25 + 0.5 * uPulse)), 2.0));
    col += vec3(0.62, 0.78, 1.0) * shell * pow(1.0 - uPulse, 2.2) * 1.3;
    col += vec3(0.9, 0.95, 1.0) * exp(-x * 5.0) * exp(-uPulse * 16.0) * 1.6 * step(R, r);
  }
  gl_FragColor = vec4(col, 1.0);
}`;

export function createHole() {
  const lens = new THREE.ShaderMaterial({
    vertexShader: LENS_VERT,
    fragmentShader: LENS_FRAG,
    uniforms: {
      tDiffuse: { value: null },
      uCenter: { value: new THREE.Vector2(0.5, 0.5) },
      uRadius: { value: 0.05 },
      uAspect: { value: 1 },
      uEntropy: { value: 0 },
      uBeam: { value: 1 },
      uPulse: { value: 1 },
      uTime: { value: 0 },
      uPhoton: { value: new THREE.Color(1, 0.86, 0.62) },
    },
    depthTest: false,
    depthWrite: false,
  });

  // Depth-only occluder for the front scene: hides whatever sits behind the hole.
  const occluder = new THREE.Mesh(
    new THREE.SphereGeometry(DISK.shadow, 48, 32),
    new THREE.MeshBasicMaterial({ colorWrite: false })
  );
  occluder.renderOrder = -100;
  occluder.frustumCulled = false;

  const warm = new THREE.Color(1.0, 0.84, 0.58);
  const cold = new THREE.Color(0.62, 0.78, 1.0);
  const right = new THREE.Vector3();
  const center = new THREE.Vector3(0, 0, 0);
  const projected = new THREE.Vector3();
  // where the shadow sits on screen: ndc centre and radius in ndc-height units
  const screen = { x: 0, y: 0, r: 0.1, aspect: 1 };

  return {
    lens,
    occluder,
    screen,
    update(camera, aspect) {
      const dist = camera.position.distanceTo(center);
      const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
      const u = lens.uniforms;
      // apparent radius of the shadow, in uv units of screen height
      u.uRadius.value = DISK.shadow / (2 * Math.sqrt(dist * dist - DISK.shadow * DISK.shadow) * tanHalf);
      u.uAspect.value = aspect;
      u.uEntropy.value = state.entropy;
      u.uPulse.value = state.pulse;
      u.uTime.value = state.clock;
      u.uPhoton.value.copy(warm).lerp(cold, THREE.MathUtils.smoothstep(state.entropy, 0.35, 1.0));
      // which side of the ring is racing toward the viewer
      right.setFromMatrixColumn(camera.matrixWorld, 0);
      const t = right.x * camera.position.z - right.z * camera.position.x;
      const len = Math.hypot(camera.position.x, camera.position.z) || 1;
      u.uBeam.value = THREE.MathUtils.clamp(t / len, -1, 1);
      projected.copy(center).project(camera);
      screen.x = projected.x;
      screen.y = projected.y;
      screen.r = u.uRadius.value * 2;
      screen.aspect = aspect;
    },
  };
}
