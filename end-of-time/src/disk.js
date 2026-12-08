import * as THREE from 'three';
import { NOISE, PALETTE } from './glsl.js';
import { state, DISK } from './state.js';

const PARTICLE_VERT = /* glsl */ `
attribute vec4 aRand; // size seed, speed jitter, phase, colour jitter
uniform float uTime, uEntropy, uScale, uSide, uPointerHeat;
uniform vec3 uCamLocal, uPointerLocal, uShock; // uShock: wavefront radius, width, power
varying vec3 vColor;
varying float vAlpha;
${PALETTE}
const float INNER = ${DISK.inner.toFixed(2)};
const float OUTER = ${DISK.outer.toFixed(2)};

void main(){
  float rho0 = position.x, th0 = position.y, h = position.z;
  float e = uEntropy;

  // Keplerian shear: the inner edge races, the outer rim crawls
  float omega = 0.62 * pow(rho0, -1.5) * (0.92 + 0.16 * aRand.y);
  float th = th0 + omega * uTime;

  // entropy: the disk puffs up and its outer rim evaporates first
  float rim = smoothstep(INNER, OUTER, rho0);
  float rho = rho0 * (1.0 + e * e * (0.25 + 1.9 * aRand.x) * rim);

  // the pointer stirs the disk: a local swirl, a lift and a flare
  vec2 base = vec2(cos(th), sin(th)) * rho0;
  vec2 dp = base - uPointerLocal.xz;
  float near = exp(-dot(dp, dp) * 0.22) * uPointerHeat;
  th += near * (0.9 + 0.7 * aRand.z);
  rho += near * (aRand.w - 0.35) * 0.9;

  // collapse pulse: a shockwave rolling outward
  float shock = exp(-pow((rho - uShock.x) / uShock.y, 2.0)) * uShock.z;
  rho += shock * 0.32;

  // density waves: two-armed spiral plus ring gaps
  float lg = log(rho);
  float arm = sin(2.0 * th + 5.5 * lg - uTime * 0.04);
  float gap = sin(rho * 7.3 + 1.7 * sin(th * 3.0 + lg * 4.0));
  float dens = clamp(0.62 + 0.3 * arm + 0.22 * gap, 0.08, 1.3);

  float thick = (0.035 + 0.03 * rho0) * (1.0 + 2.2 * e);
  float y = h * thick + near * (aRand.w - 0.25) * 1.1;
  vec3 pos = vec3(cos(th) * rho, y, sin(th) * rho);

  // split into the half behind the hole (lensed) and the half in front (drawn over the shadow)
  float keep = step(dot(pos, uCamLocal) * uSide, 0.0);

  // Doppler beaming: the side racing toward the viewer burns brighter and bluer
  vec3 tangent = vec3(-sin(th), 0.0, cos(th));
  float dop = dot(tangent, uCamLocal);
  float beam = pow(1.0 + 0.42 * dop, 2.4);

  float t = clamp((rho - INNER) / (OUTER - INNER), 0.0, 1.0);
  vec3 col = emberRamp(t);
  col = mix(col, col * vec3(0.55, 0.75, 1.35) + vec3(0.0, 0.02, 0.08), smoothstep(0.3, 1.0, e));
  col = mix(col, vec3(0.75, 0.86, 1.0), 0.3 * max(dop, 0.0) * (1.0 - t));

  // each particle has its own dying time: the outer disk goes first, the inner ring goes last
  float death = mix(1.10, 0.30, pow(t, 0.7)) + (aRand.z - 0.5) * 0.14;
  float alive = 1.0 - smoothstep(death - 0.09, death + 0.02, e);

  float edge = smoothstep(INNER * 0.97, INNER * 1.22, rho0) * (1.0 - smoothstep(OUTER * 0.7, OUTER, rho0));
  float hot = 0.8 + 0.5 * exp(-(rho0 - INNER) * 1.1);
  float big = step(0.988, aRand.x);
  float twinkle = 0.82 + 0.18 * sin(uTime * (2.0 + 4.0 * aRand.y) + aRand.z * 61.0);

  vColor = col * beam * hot * (0.3 + 0.42 * aRand.x + 1.3 * big) * twinkle;
  vAlpha = dens * edge * alive * (0.3 + 0.7 * aRand.z) * (1.0 + 1.6 * near + 2.4 * shock) * keep;

  vec4 mv = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mv;
  if (keep < 0.5) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);

  float size = (0.014 + 0.05 * aRand.x * aRand.x + 0.05 * big) * uScale / max(-mv.z, 0.1);
  float s = clamp(size, 1.0, 48.0);
  vAlpha *= (size / s) * (size / s);
  gl_PointSize = s;
}`;

const PARTICLE_FRAG = /* glsl */ `
precision highp float;
varying vec3 vColor;
varying float vAlpha;
void main(){
  vec2 c = gl_PointCoord - 0.5;
  float r2 = dot(c, c);
  if (r2 > 0.25) discard;
  float core = exp(-r2 * 30.0);
  float halo = exp(-r2 * 7.5) * 0.3;
  gl_FragColor = vec4(vColor * (core + halo) * vAlpha, 1.0);
}`;

// A soft continuous body under the particles so the disk reads as luminous matter, not dots.
const GLOW_VERT = /* glsl */ `
varying vec3 vLocal;
void main(){
  vLocal = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const GLOW_FRAG = /* glsl */ `
precision highp float;
varying vec3 vLocal;
uniform float uTime, uEntropy, uSide, uPointerHeat;
uniform vec3 uCamLocal, uPointerLocal, uShock;
${NOISE}
${PALETTE}
const float INNER = ${DISK.inner.toFixed(2)};
const float OUTER = ${DISK.outer.toFixed(2)};
void main(){
  float rho = length(vLocal.xz);
  if (dot(vLocal, uCamLocal) * uSide > 0.0) discard;
  float th = atan(vLocal.z, vLocal.x);
  float t = clamp((rho - INNER) / (OUTER - INNER), 0.0, 1.0);
  float lg = log(rho);
  float th2 = th + 2.75 * lg;
  float n = fbm3(vec3(cos(th2) * 2.2, sin(th2) * 2.2, rho * 0.9 - uTime * 0.05));
  float n2 = fbm3(vec3(cos(th) * 5.0, sin(th) * 5.0, rho * 2.6 + uTime * 0.03));
  float arm = 0.55 + 0.45 * sin(2.0 * th + 5.5 * lg - uTime * 0.04);
  float body = smoothstep(INNER * 0.96, INNER * 1.18, rho) * (1.0 - smoothstep(OUTER * 0.55, OUTER * 1.12, rho));
  float hot = 0.16 + 0.6 * exp(-(rho - INNER) * 0.6);
  float dens = clamp(0.5 + 0.55 * n + 0.3 * n2, 0.0, 1.4) * (0.55 + 0.45 * arm);
  float death = mix(1.08, 0.32, pow(t, 0.7));
  float alive = 1.0 - smoothstep(death - 0.1, death + 0.02, uEntropy);

  vec2 dp = vLocal.xz - uPointerLocal.xz;
  float near = exp(-dot(dp, dp) * 0.2) * uPointerHeat;
  float shock = exp(-pow((rho - uShock.x) / (uShock.y * 1.6), 2.0)) * uShock.z;

  vec3 tangent = vec3(-sin(th), 0.0, cos(th));
  float dop = dot(tangent, uCamLocal);
  float beam = pow(1.0 + 0.42 * dop, 2.2);

  vec3 col = emberRamp(t);
  col = mix(col, col * vec3(0.55, 0.75, 1.35) + vec3(0.0, 0.02, 0.08), smoothstep(0.3, 1.0, uEntropy));
  float a = body * dens * (0.16 + 0.9 * hot) * alive * beam * (1.0 + 1.3 * near + 2.6 * shock);
  gl_FragColor = vec4(col * a * 0.27, 1.0);
}`;

function makeGeometry(count) {
  const position = new Float32Array(count * 3);
  const rand = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    const rho = DISK.inner + (DISK.outer - DISK.inner) * Math.pow(Math.random(), 1.55);
    position[i * 3] = rho;
    position[i * 3 + 1] = Math.random() * Math.PI * 2;
    position[i * 3 + 2] = (Math.random() + Math.random() + Math.random() - 1.5) / 1.5;
    rand[i * 4] = Math.random();
    rand[i * 4 + 1] = Math.random();
    rand[i * 4 + 2] = Math.random();
    rand[i * 4 + 3] = Math.random();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geo.setAttribute('aRand', new THREE.BufferAttribute(rand, 4));
  return geo;
}

export function createDisk({ count = 240000 } = {}) {
  const group = new THREE.Group();
  group.name = 'disk';
  const shared = {
    uTime: { value: 0 },
    uEntropy: { value: 0 },
    uScale: { value: 800 },
    uPointerHeat: { value: 0 },
    uCamLocal: { value: new THREE.Vector3(0, 1, 0) },
    uPointerLocal: { value: new THREE.Vector3(999, 0, 999) },
    uShock: { value: new THREE.Vector3(0, 0.55, 0) },
  };
  const geo = makeGeometry(count);
  const glowGeo = new THREE.RingGeometry(DISK.inner * 0.9, DISK.outer * 1.2, 220, 24);
  glowGeo.rotateX(-Math.PI / 2);

  const meshes = [];
  for (const side of [1, -1]) {
    const mat = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      uniforms: { ...shared, uSide: { value: side } },
      transparent: true,
      depthWrite: false,
      depthTest: side < 0,
      blending: THREE.AdditiveBlending,
    });
    const points = new THREE.Points(geo, mat);
    points.frustumCulled = false;
    points.renderOrder = side < 0 ? 3 : 0;
    group.add(points);
    meshes.push(points);

    const glowMat = new THREE.ShaderMaterial({
      vertexShader: GLOW_VERT,
      fragmentShader: GLOW_FRAG,
      uniforms: { ...shared, uSide: { value: side } },
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    const glow = new THREE.Mesh(glowGeo, glowMat);
    glow.frustumCulled = false;
    glow.renderOrder = side < 0 ? 2 : 1;
    group.add(glow);
    meshes.push(glow);
  }

  // `uniforms` objects are spread per material, so shared references must be re-pointed by hand
  for (const m of meshes) {
    for (const k of Object.keys(shared)) m.material.uniforms[k] = shared[k];
  }

  return {
    group,
    back: group.children[0],
    front: group.children[2],
    setCount(n) {
      geo.setDrawRange(0, Math.min(count, Math.floor(n)));
    },
    update(camera, scale) {
      shared.uTime.value = state.time;
      shared.uEntropy.value = state.entropy;
      shared.uScale.value = scale;
      shared.uPointerHeat.value = state.pointerHeat;
      shared.uCamLocal.value.copy(camera.position).normalize();
      shared.uPointerLocal.value.copy(state.pointerLocal);
      const p = state.pulse;
      const power = p < 1 ? Math.pow(1 - p, 1.6) : 0;
      shared.uShock.value.set(DISK.inner * 0.9 + p * 7.5, 0.55, power);
    },
  };
}
