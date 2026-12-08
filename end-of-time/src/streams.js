import * as THREE from 'three';
import { state } from './state.js';

const NECK = 1.7;   // height at which the funnel leaves the hole
const TOP = 20.0;   // height of the funnel rim
const SPREAD = 3.4; // radius at the rim

// The last grains of time: two funnels of falling light, one from each pole, meeting at the hole.
// Together they form an hourglass whose neck is the singularity.
const STREAM_VERT = /* glsl */ `
attribute vec4 aRand;
uniform float uTime, uEntropy, uScale, uSide, uAspect;
uniform vec3 uCamLocal, uHole;
varying vec3 vColor;
varying float vAlpha;
void main(){
  float sgn = position.x;
  float life = fract(position.y + uTime * (0.030 + 0.028 * aRand.x));
  float t = 1.0 - life;                          // 1 at the rim of the funnel, 0 at the neck
  float h0 = ${TOP.toFixed(1)} * (0.62 + 0.38 * aRand.y);
  float y = sgn * (${NECK.toFixed(1)} * t + (h0 - ${NECK.toFixed(1)}) * pow(t, 1.25));
  float r0 = 0.4 + ${SPREAD.toFixed(1)} * pow(aRand.z, 1.7);
  float rad = 0.12 + r0 * pow(t, 0.75);
  float swirl = (1.0 / (t + 0.12) - 0.89) * (0.55 + 0.5 * aRand.w);
  float ang = aRand.w * 6.2831853 + swirl * 1.9 * sgn;
  vec3 pos = vec3(cos(ang) * rad, y, sin(ang) * rad);

  float keep = step(dot(pos, uCamLocal) * uSide, 0.0);
  float death = 0.42 + 0.6 * aRand.z;
  float alive = 1.0 - smoothstep(death - 0.08, death + 0.04, uEntropy);

  float fade = smoothstep(1.0, 0.8, t) * (0.3 + 0.7 * pow(1.0 - t, 1.5));
  vec3 far = vec3(0.26, 0.42, 1.0);
  vec3 near = vec3(1.0, 0.82, 0.55);
  vec3 col = mix(far, near, pow(1.0 - t, 1.6));
  col = mix(col, col * vec3(0.6, 0.78, 1.3), smoothstep(0.3, 1.0, uEntropy));

  vColor = col * (0.16 + 0.3 * aRand.x);
  // matter vanishes as it reaches the horizon
  float reach = smoothstep(1.4, 2.6, length(pos));
  vAlpha = fade * alive * reach * (0.35 + 0.65 * aRand.y) * keep;

  vec4 mv = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mv;
  // nothing may veil the shadow: fade whatever crosses it on screen
  vec2 hd = (gl_Position.xy / gl_Position.w - uHole.xy) * vec2(uAspect, 1.0);
  vAlpha *= smoothstep(uHole.z * 0.95, uHole.z * 1.45, length(hd));
  if (keep < 0.5) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  float size = (0.04 + 0.1 * aRand.x * aRand.x) * uScale / max(-mv.z, 0.1);
  float s = clamp(size, 1.0, 40.0);
  vAlpha *= (size / s) * (size / s);
  gl_PointSize = s;
}`;

const STREAM_FRAG = /* glsl */ `
precision highp float;
varying vec3 vColor;
varying float vAlpha;
void main(){
  vec2 c = gl_PointCoord - 0.5;
  float r2 = dot(c, c);
  if (r2 > 0.25) discard;
  float core = exp(-r2 * 26.0);
  float halo = exp(-r2 * 6.5) * 0.32;
  gl_FragColor = vec4(vColor * (core + halo) * vAlpha, 1.0);
}`;

// A glassy shell around the grains: bright where the surface turns away from the eye,
// so the two funnels read as one hourglass.
const SHELL_VERT = /* glsl */ `
varying vec3 vLocal;
varying vec3 vNormalW;
varying vec3 vViewDir;
varying vec4 vClip;
void main(){
  vLocal = position;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vNormalW = mat3(modelMatrix) * normal;
  vViewDir = cameraPosition - wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
  vClip = gl_Position;
}`;

const SHELL_FRAG = /* glsl */ `
precision highp float;
varying vec3 vLocal;
varying vec3 vNormalW;
varying vec3 vViewDir;
varying vec4 vClip;
uniform float uTime, uEntropy, uSide, uAspect;
uniform vec3 uCamLocal, uHole;
void main(){
  if (dot(vLocal, uCamLocal) * uSide > 0.0) discard;
  vec2 hd = (vClip.xy / vClip.w - uHole.xy) * vec2(uAspect, 1.0);
  float clear = smoothstep(uHole.z * 0.95, uHole.z * 1.5, length(hd));
  float t = clamp((abs(vLocal.y) - ${NECK.toFixed(1)}) / ${(TOP - NECK).toFixed(1)}, 0.0, 1.0);
  float ndv = abs(dot(normalize(vNormalW), normalize(vViewDir)));
  float rim = pow(1.0 - ndv, 2.5);
  float ang = atan(vLocal.z, vLocal.x);
  float flow = uTime * 0.36;
  float streak = 0.55 + 0.45 * sin(ang * 7.0 + t * 9.0 + flow);
  streak *= 0.7 + 0.3 * sin(ang * 17.0 - t * 5.0 + flow * 1.7);
  float a = (0.08 + 0.92 * rim) * streak * pow(1.0 - t, 1.3) * smoothstep(0.02, 0.16, t);
  vec3 col = mix(vec3(1.0, 0.78, 0.5), vec3(0.28, 0.44, 1.0), pow(t, 0.6));
  float alive = 1.0 - smoothstep(0.55, 1.0, uEntropy);
  gl_FragColor = vec4(col * a * 0.13 * (0.2 + 0.8 * alive) * clear, 1.0);
}`;

// Ash drifting through the void: gives the volume depth and parallax as the camera orbits.
const MOTE_VERT = /* glsl */ `
attribute vec4 aRand;
uniform float uTime, uEntropy, uScale, uAspect;
uniform vec3 uHole;
varying vec3 vColor;
varying float vAlpha;
varying float vSoft;
void main(){
  vec3 p = position;
  float a = uTime * 0.012 * (0.3 + aRand.x) + aRand.y * 6.2831853;
  float cs = cos(a), sn = sin(a);
  p.xz = vec2(cs * p.x - sn * p.z, sn * p.x + cs * p.z);
  p.y += sin(uTime * 0.12 * (0.4 + aRand.z) + aRand.w * 20.0) * 0.5;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  float dist = max(-mv.z, 0.1);
  float size = (0.05 + 0.2 * aRand.x * aRand.x) * uScale / dist;
  gl_PointSize = clamp(size, 1.0, 110.0);
  vSoft = clamp(size / 110.0, 0.0, 1.0);
  vec3 warm = vec3(1.0, 0.72, 0.42);
  vec3 cold = vec3(0.5, 0.66, 1.0);
  vColor = mix(warm, cold, aRand.w) * (0.6 + 0.6 * aRand.z);
  // ash thickens as the cosmos burns out
  float amount = mix(0.35, 1.0, smoothstep(0.2, 0.9, uEntropy));
  vAlpha = (0.03 + 0.11 * aRand.z) * amount * mix(1.0, 0.16, vSoft) * smoothstep(0.8, 4.0, dist);
  vec2 hd = (gl_Position.xy / gl_Position.w - uHole.xy) * vec2(uAspect, 1.0);
  vAlpha *= smoothstep(uHole.z * 0.95, uHole.z * 1.6, length(hd));
}`;

const MOTE_FRAG = /* glsl */ `
precision highp float;
varying vec3 vColor;
varying float vAlpha;
varying float vSoft;
void main(){
  vec2 c = gl_PointCoord - 0.5;
  float r = length(c) * 2.0;
  if (r > 1.0) discard;
  float sharp = exp(-r * r * 5.0);
  float bokeh = smoothstep(1.0, 0.82, r) * (0.55 + 0.45 * smoothstep(0.55, 0.95, r));
  float a = mix(sharp, bokeh, smoothstep(0.08, 0.5, vSoft));
  gl_FragColor = vec4(vColor * a * vAlpha, 1.0);
}`;

function makeShellGeometry() {
  const pts = [];
  const steps = 28;
  for (let k = 0; k <= steps; k++) {
    const u = k / steps;
    pts.push(new THREE.Vector2(0.3 + SPREAD * Math.pow(u, 0.75), NECK + (TOP - NECK) * u));
  }
  return new THREE.LatheGeometry(pts, 72);
}

export function createStreams({ count = 38000, moteCount = 5200 } = {}) {
  const back = new THREE.Group();
  const front = new THREE.Group();
  back.name = 'streams-back';
  front.name = 'streams-front';

  const position = new Float32Array(count * 3);
  const rand = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    position[i * 3] = i % 2 === 0 ? 1 : -1;
    position[i * 3 + 1] = Math.random();
    position[i * 3 + 2] = Math.random();
    for (let k = 0; k < 4; k++) rand[i * 4 + k] = Math.random();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geo.setAttribute('aRand', new THREE.BufferAttribute(rand, 4));

  const shared = {
    uTime: { value: 0 },
    uEntropy: { value: 0 },
    uScale: { value: 800 },
    uAspect: { value: 1 },
    uCamLocal: { value: new THREE.Vector3(0, 1, 0) },
    uHole: { value: new THREE.Vector3(0, 0, 0.1) },
  };
  const shellGeo = makeShellGeometry();
  [1, -1].forEach((side) => {
    const uniforms = { ...shared, uSide: { value: side } };
    for (const k of Object.keys(shared)) uniforms[k] = shared[k];
    const target = side > 0 ? back : front;
    const mat = new THREE.ShaderMaterial({
      vertexShader: STREAM_VERT,
      fragmentShader: STREAM_FRAG,
      uniforms,
      transparent: true,
      depthWrite: false,
      depthTest: side < 0,
      blending: THREE.AdditiveBlending,
    });
    const points = new THREE.Points(geo, mat);
    points.frustumCulled = false;
    points.renderOrder = 4;
    target.add(points);

    const shellMat = new THREE.ShaderMaterial({
      vertexShader: SHELL_VERT,
      fragmentShader: SHELL_FRAG,
      uniforms,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    for (const sy of [1, -1]) {
      const shell = new THREE.Mesh(shellGeo, shellMat);
      shell.scale.y = sy;
      shell.frustumCulled = false;
      shell.renderOrder = 3;
      target.add(shell);
    }
  });

  const mp = new Float32Array(moteCount * 3);
  const mr = new Float32Array(moteCount * 4);
  for (let i = 0; i < moteCount; i++) {
    const r = 6 + Math.pow(Math.random(), 0.7) * 48;
    const th = Math.random() * Math.PI * 2;
    const y = (Math.random() * 2 - 1) * (5 + r * 0.42);
    mp[i * 3] = Math.cos(th) * r;
    mp[i * 3 + 1] = y;
    mp[i * 3 + 2] = Math.sin(th) * r;
    for (let k = 0; k < 4; k++) mr[i * 4 + k] = Math.random();
  }
  const moteGeo = new THREE.BufferGeometry();
  moteGeo.setAttribute('position', new THREE.BufferAttribute(mp, 3));
  moteGeo.setAttribute('aRand', new THREE.BufferAttribute(mr, 4));
  const moteMat = new THREE.ShaderMaterial({
    vertexShader: MOTE_VERT,
    fragmentShader: MOTE_FRAG,
    uniforms: {
      uTime: shared.uTime,
      uEntropy: shared.uEntropy,
      uScale: shared.uScale,
      uAspect: shared.uAspect,
      uHole: shared.uHole,
    },
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
  });
  const motes = new THREE.Points(moteGeo, moteMat);
  motes.frustumCulled = false;
  motes.renderOrder = 8;
  front.add(motes);

  return {
    back,
    front,
    setCount(n) {
      geo.setDrawRange(0, Math.min(count, Math.floor(n)));
    },
    update(camera, scale, holeScreen) {
      shared.uTime.value = state.time;
      shared.uEntropy.value = state.entropy;
      shared.uScale.value = scale;
      shared.uCamLocal.value.copy(camera.position).normalize();
      if (holeScreen) {
        shared.uAspect.value = holeScreen.aspect;
        shared.uHole.value.set(holeScreen.x, holeScreen.y, holeScreen.r);
      }
    },
  };
}
